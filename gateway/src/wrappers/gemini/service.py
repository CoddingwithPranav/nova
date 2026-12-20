import asyncio
import contextlib
import os
import uuid
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, TypeVar

from curl_cffi import CurlFollow, CurlHttpVersion
from curl_cffi.requests import AsyncSession
from gemini_webapi import GeminiClient, GeneratedImage
from gemini_webapi.constants import BROWSER_TYPE
from gemini_webapi.exceptions import AuthError

from core.media import image_extension

from .app_music import (
    APP_TRACK_WAIT_SECONDS,
    AppMusicRefused,
    AppSignedOutError,
    AppStepError,
    AppUnavailableError,
    GeminiAppClient,
)
from .schemas import Asset, GenerationResponse, ModelInfo
from .session import SETUP_GUIDANCE, GeminiSessionManager, GeminiSignedOutError

T = TypeVar("T")


class MediaNotReturnedError(RuntimeError):
    pass


def download_session(media: Any, timeout: float) -> AsyncSession:
    """A session for downloading one generated file, with a real timeout.

    `gemini_webapi` downloads a file it has no session for through a fresh
    `AsyncSession` built with no timeout, so curl_cffi's 30-second default
    applied: on nova a 2.7 MB track was still arriving at 30 s, the download
    was cut off, and a track Gemini had already generated was lost and
    reported permanent (2026-10-03). The same session the library builds,
    with `MEDIA_DOWNLOAD_TIMEOUT` as its deadline.
    """
    ref = getattr(media, "client_ref", None)
    return AsyncSession(
        impersonate=getattr(ref, "impersonate", BROWSER_TYPE) if ref else BROWSER_TYPE,
        allow_redirects=CurlFollow.SAFE,
        http_version=CurlHttpVersion.NONE,
        cookies=getattr(ref, "cookies", None) if ref else None,
        proxy=getattr(media, "proxy", None),
        timeout=timeout,
    )


class GeminiService:
    def __init__(
        self,
        session: GeminiSessionManager,
        output_dir: Path,
        max_concurrency: int = 2,
        media_download_timeout: float = 1800,
        video_generation_timeout: float = 600,
    ):
        self.session = session
        self.output_dir = output_dir.resolve()
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self._semaphore = asyncio.Semaphore(max_concurrency)
        self._video_lock = asyncio.Lock()
        self._media_download_timeout = media_download_timeout
        self._video_generation_timeout = video_generation_timeout

    # -- what the account pool needs of a client ---------------------------

    @property
    def account(self):
        """The account this service speaks for, for the pool's reporting."""
        return self.session.account

    @property
    def id(self) -> str:
        """The pool's key for this service."""
        return self.session.account.id if self.session.account else "default"

    def state(self) -> dict[str, object]:
        return self.session.state()

    async def health(self) -> dict[str, object]:
        return self.session.health()

    async def start(self) -> None:
        await self.session.start()

    async def close(self) -> None:
        if self._app is not None:
            with contextlib.suppress(Exception):
                await self._app.close()
        await self.session.close()

    _app: GeminiAppClient | None = None

    def _app_client(self) -> GeminiAppClient | None:
        """This account's Gemini app browser - music is made there (app_music.py)."""
        account = getattr(self.session, "account", None)
        if account is None or os.getenv("GEMINI_APP_MUSIC", "1") == "0":
            return None
        if self._app is None:
            self._app = GeminiAppClient(account=account, output_dir=self.output_dir)
        return self._app

    _settling: asyncio.Task[bool] | None = None

    def note_source_changed(self) -> None:
        """The profile was re-imported or signed in: re-read it now, not on the
        next quiet tick. Fire-and-forget, from the pool's synchronous hook.

        The recorded error is dropped **here**, synchronously, rather than
        waiting for the refresh to succeed. It describes the session that was
        just replaced, and `state()` reports it as the account's `detail` — so
        a row went on saying "signed out" after a successful sign-in until
        some later refresh happened to clear it. A stale reason is worse than
        none: this one is read as the account's whole status.
        """
        self.session.last_error = None
        self._settling = asyncio.get_running_loop().create_task(self.session.refresh(force=True))

    async def probe(self) -> dict[str, Any]:
        """Actually try this account's Google session, and say what happened.

        Cheap and therefore the one to run first: Gemini is plain HTTP on the
        cookie jar, no browser. And because Flow reads the *same* jar, this
        answers "is this profile still signed in to Google" for both — the
        question the operator was asking, which no cached read could answer:
        all nineteen profiles claimed `ready: true` while fifteen carried
        "cookies have expired" in the very same row.
        """
        account = self.session.account
        verdict: dict[str, Any] = {
            "account": account.id if account else "default",
            "email": account.email if account else None,
        }
        try:
            await self.session.refresh(force=True)
        except Exception as exc:  # noqa: BLE001 - a probe reports, never raises
            return {**verdict, "verdict": "error", "detail": str(exc)}
        # Judged by the client the refresh left, never by `state()`: when the
        # refresh fails the client stays unstarted and `state()` falls back to
        # "a cookie exists", so this probe answered `ok` for a session Google
        # had just refused — and the roster's own complaint flipped the row
        # back to signed out a quarter-hour later (nova, 2026-10-18).
        if self.session.available:
            return {**verdict, "verdict": "ok", "email": self.session.state().get("email"), "detail": None}
        detail = self.session.status_detail
        if self.session.signed_out:
            return {**verdict, "verdict": "signed_out", "detail": detail}
        return {**verdict, "verdict": "error", "detail": detail}

    async def settle(self) -> None:
        """Wait for the re-read `note_source_changed` started, if one is running.

        The hook is called from a synchronous pool callback, so it can only
        schedule the work — and `signed_out` reads the client's account status,
        which does not change until that work lands. A caller who is about to
        report this account's state (the admin Finish route) awaits this first;
        everything else carries on and reads the truth a moment later.
        """
        task = self._settling
        if task is None:
            return
        with contextlib.suppress(Exception):
            await task

    @property
    def client(self) -> GeminiClient:
        """The live client. Re-read every time so a session refresh is picked up."""
        return self.session.require_client()

    async def _with_renewal(self, call: Callable[[], Awaitable[T]]) -> T:
        """Run `call`, renewing the browser session once if it expired mid-flight.

        Google can invalidate a session between requests. Rather than surfacing
        that as a 401 the caller must retry by hand, re-read the cookies from
        Firefox and try once more. Deliberately single-shot: a genuinely dead
        session fails fast instead of looping.
        """
        try:
            return await call()
        except AuthError as exc:
            if not await self.session.renew_now():
                # Renewed from Firefox and still refused: that is a signed-out
                # account, which the pool skips and the gateway reports as such.
                raise GeminiSignedOutError(
                    f"Gemini refused the session even after re-reading Firefox: "
                    f"{exc} {SETUP_GUIDANCE}"
                ) from exc
        try:
            return await call()
        except AuthError as exc:
            raise GeminiSignedOutError(
                f"Gemini refused the freshly renewed session too: {exc} "
                f"{SETUP_GUIDANCE}"
            ) from exc

    async def generate(self, prompt: str, model: str | None = None) -> GenerationResponse:
        selected_model = self.select_model(model, preferred="flash")
        async with self._semaphore:
            response = await self._with_renewal(
                lambda: self.client.generate_content(prompt, model=selected_model)
            )
        assets = [
            Asset(kind="image", url=image.url)
            for image in response.images
            if getattr(image, "url", None)
        ]
        return GenerationResponse(
            text=response.text,
            model=selected_model,
            thoughts=response.thoughts,
            metadata=response.metadata,
            assets=assets,
        )

    async def analyze_media(
        self, prompt: str, model: str | None = None, video_path: Path | None = None, image: bytes | None = None
    ) -> GenerationResponse:
        """Asks Gemini to describe or answer questions about an attached
        video or image — the plain `generate` path with a file attached,
        never the image/video *generation* tools. Nothing here expects
        Gemini to return media: a clip or picture goes in, a read of it
        comes back as `response.text`.

        `video_path` is already resolved to a file on disk (the caller's:
        `resolve_video` streams a URL or large base64 payload straight to
        disk rather than holding it in memory, unlike `image`, which is
        small enough to pass as bytes the way `generate_image` already
        does). Exactly one of `video_path`/`image` is expected.
        """
        selected_model = self.select_model(model, preferred="pro")
        files: list[Path] | None = None
        if video_path is not None:
            files = [video_path]
        elif image:
            extension = image_extension(image) or ".png"
            source = self.output_dir / f"source_{uuid.uuid4().hex}{extension}"
            source.write_bytes(image)
            files = [source]
        async with self._semaphore:
            response = await self._with_renewal(
                lambda: self.client.generate_content(prompt, files=files, model=selected_model)
            )
        return GenerationResponse(
            text=response.text,
            model=selected_model,
            thoughts=response.thoughts,
            metadata=response.metadata,
            assets=[],
        )

    async def generate_video(
        self, prompt: str, model: str | None = None, image: bytes | None = None
    ) -> GenerationResponse:
        # `model` is the public "gemini-3-video" literal, which is a pipeline name
        # rather than a real web model; Veo is invoked as a tool of the Pro model.
        selected_model = self.select_model(None, preferred="pro")
        if image:
            # Deliberately terse. Gemini refuses the instruction-heavy phrasing
            # used for text-to-video ("I cannot generate or return video files
            # directly in this chat") when an image is attached, but produces a
            # video for a short natural request. Do not "improve" this wording.
            generation_prompt = f"{prompt}\n\nMake a video of it."
        else:
            generation_prompt = (
                "Generate a video using Gemini's video generation tool (Veo). "
                "Return the generated video, not a description, storyboard, script, or "
                f"prompt suggestions. Video description: {prompt}"
            )
        # A named file, never bare bytes: gemini_webapi names an in-memory upload
        # `input_<n>.txt` and sends it as text/plain, so Gemini received the
        # picture as a text file and the request stalled without ever becoming
        # a conversation - ten silent minutes, then a timeout.
        files: list[Path] | None = None
        if image:
            extension = image_extension(image) or ".png"
            source = self.output_dir / f"source_{uuid.uuid4().hex}{extension}"
            source.write_bytes(image)
            files = [source]
        async with self._video_lock:
            response = await asyncio.wait_for(
                self._with_renewal(
                    lambda: self.client.generate_content(
                        generation_prompt, files=files, model=selected_model
                    )
                ),
                timeout=self._video_generation_timeout,
            )
            if not response.videos:
                reason = response.text or "Gemini returned no generated video."
                raise MediaNotReturnedError(
                    "Gemini did not invoke its video generation tool. Video generation "
                    "requires an eligible subscription/account, a supported region, and "
                    f"remaining daily video quota. Gemini response: {reason}"
                )
            saved = await asyncio.wait_for(
                asyncio.gather(
                    *(self._save(video) for video in response.videos)
                ),
                timeout=self._media_download_timeout,
            )
        result = self._with_downloads(response, saved, selected_model)
        # Callers key off the pipeline name, so keep reporting it rather than the
        # underlying Pro model that actually ran the tool.
        result.model = "gemini-3-video"
        return result

    async def generate_image(
        self,
        prompt: str,
        model: str | None = None,
        image: bytes | None = None,
        references: list[bytes] | None = None,
    ) -> GenerationResponse:
        selected_model = self.select_model(model, preferred="pro")
        files: list[Path] | None = None
        if references and image:
            # The first file is the picture to edit; the rest are held to -
            # a reel's place sheet beside its character sheet (2026-10-17).
            prompt = (
                f"{prompt}\n\nThe other attached pictures show the place and the objects: "
                "keep them exactly as drawn, each object exactly as many times as shown."
            )
        if image:
            # Terse with a picture attached, for the reason `generate_video`
            # gives: the tool-naming phrasing makes Gemini describe instead of
            # draw when there is an image to talk about. A named file, never
            # bare bytes - see the note there too.
            generation_prompt = f"{prompt}\n\nEdit this image accordingly and return the edited image."
            extension = image_extension(image) or ".png"
            source = self.output_dir / f"source_{uuid.uuid4().hex}{extension}"
            source.write_bytes(image)
            files = [source]
            for reference in references or []:
                path = self.output_dir / f"source_{uuid.uuid4().hex}{image_extension(reference) or '.png'}"
                path.write_bytes(reference)
                files.append(path)
        else:
            generation_prompt = (
                "Use Gemini's image generation tool (Nano Banana) to generate an image. "
                "Return the generated image, not prompt suggestions, instructions, or web images. "
                f"Image description: {prompt}"
            )
        async with self._semaphore:
            response = await self._with_renewal(
                lambda: self.client.generate_content(
                    generation_prompt, files=files, model=selected_model
                )
            )
            generated_images = [
                image for image in response.images if isinstance(image, GeneratedImage)
            ]
            if not generated_images:
                reason = response.text or "Gemini returned no generated image."
                raise MediaNotReturnedError(
                    "Gemini did not invoke its image generation tool. Image generation "
                    "requires a signed-in 18+ account and a supported country/language. "
                    f"Gemini response: {reason}"
                )
            saved = await asyncio.wait_for(
                asyncio.gather(
                    *(self._save(image) for image in generated_images)
                ),
                timeout=self._media_download_timeout,
            )

        assets = [
            Asset(
                kind="image",
                url=f"/files/{Path(path).resolve().relative_to(self.output_dir).as_posix()}",
            )
            for path in saved
        ]
        return GenerationResponse(
            text=response.text,
            model=selected_model,
            thoughts=response.thoughts,
            metadata=response.metadata,
            assets=assets,
        )

    async def generate_music(
        self,
        prompt: str,
        model: str | None = None,
        download_type: str = "both",
        pro: bool = True,
    ) -> GenerationResponse:
        # Pro is what makes Gemini write a full-length track; without it the tool
        # returns a ~30 second clip. An explicitly named model still wins, so a
        # caller can pin one.
        app = self._app_client()
        if app is not None:
            try:
                made = await app.make_music(prompt, timeout=min(self._media_download_timeout, APP_TRACK_WAIT_SECONDS))
            except AppMusicRefused as exc:
                raise MediaNotReturnedError(
                    "Gemini did not invoke its music generation tool (in the Gemini app). "
                    f"Gemini response: {exc.text}"
                ) from exc
            except AppSignedOutError:
                raise
            except (AppUnavailableError, AppStepError) as exc:
                # This account's app would not make it this time (a step the
                # page refused, a browser that would not start). The legacy
                # web route is no fallback - on the same accounts it answered
                # false limits - so it is said as this account's failure and
                # the lab asks the next one.
                raise MediaNotReturnedError(
                    f"Gemini did not invoke its music generation tool (the Gemini app failed: {exc})."
                ) from exc
            else:
                filename = Path(made["path"]).resolve().relative_to(self.output_dir)
                return GenerationResponse(
                    text=made["text"] or "Music created in the Gemini app.",
                    model="gemini-app",
                    assets=[Asset(kind="audio", url=f"/files/{filename.as_posix()}")],
                )
        selected_model = self.select_model(model, preferred="pro" if pro else "flash")
        generation_prompt = (
            "Generate a music track using Gemini's music generation tool. "
            "Return the generated audio/media asset, not lyrics, instructions, code, or "
            f"prompt suggestions. Music description: {prompt}"
        )
        async with self._semaphore:
            response = await self._with_renewal(
                lambda: self.client.generate_content(
                    generation_prompt, model=selected_model
                )
            )
            if not response.media:
                reason = response.text or "Gemini returned no music."
                raise MediaNotReturnedError(
                    "Gemini did not invoke its music generation tool. Music generation "
                    "requires an eligible subscription/account and supported region. "
                    f"Gemini response: {reason}"
                )
            saved = await asyncio.wait_for(
                asyncio.gather(
                    *(
                        self._save(media, download_type=download_type)
                        for media in response.media
                    )
                ),
                timeout=self._media_download_timeout,
            )
        return self._with_downloads(response, saved, selected_model)

    async def _save(self, media: Any, **kwargs: Any) -> Any:
        """`media.save` into the output directory, through `download_session`."""
        if getattr(media, "client", None) is not None:
            return await media.save(path=str(self.output_dir), **kwargs)
        session = download_session(media, self._media_download_timeout)
        try:
            return await media.save(path=str(self.output_dir), client=session, **kwargs)
        finally:
            with contextlib.suppress(Exception):
                await session.close()

    def list_models(self) -> list[ModelInfo]:
        return [
            ModelInfo(
                name=model.model_name,
                display_name=model.display_name,
                description=model.description,
                available=model.is_available,
                aliases=model.aliases,
            )
            for model in (self.client.list_models() or [])
        ]

    def select_model(self, requested: str | None, preferred: str) -> str | None:
        if requested:
            return self.client.resolve_model(requested).model_name

        available = [
            model for model in (self.client.list_models() or []) if model.is_available
        ]
        matches = [
            model
            for model in available
            if preferred
            in " ".join(
                [model.model_name, model.display_name, *model.aliases]
            ).lower()
        ]
        selected = min(matches, key=lambda item: len(item.model_name)) if matches else None
        return selected.model_name if selected else None

    def _with_downloads(
        self,
        response: Any,
        saved: list[dict[str, str | None]],
        model: str | None,
    ) -> GenerationResponse:
        assets: list[Asset] = []
        for result in saved:
            for kind, path in result.items():
                if path:
                    filename = Path(path).resolve().relative_to(self.output_dir)
                    assets.append(Asset(kind=kind, url=f"/files/{filename.as_posix()}"))
        return GenerationResponse(
            text=response.text,
            model=model,
            thoughts=response.thoughts,
            metadata=response.metadata,
            assets=assets,
        )
