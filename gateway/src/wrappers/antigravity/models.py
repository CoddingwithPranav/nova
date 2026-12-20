"""The public models, and how a requested name becomes a wire model + thinking.

Antigravity's wire ids differ from the ids people use (`gemini-3.5-flash-high`
is `gemini-3-flash-agent` on the wire, with a numeric thinking budget). This is
the CLI's resolver, ported from `model-registry.js` / `model-resolver.js`, so
every id the TypeScript server accepted still works.
"""

import re
from dataclasses import dataclass, field
from typing import Any

from .errors import UnsupportedReasoningEffortError

TEXT_IN = ("text", "image", "pdf")


@dataclass(frozen=True)
class Variant:
    disabled: bool = False
    thinking_level: str | None = None
    thinking_budget: int | None = None


@dataclass(frozen=True)
class ModelDefinition:
    id: str
    name: str
    reasoning: bool
    context: int
    output: int
    input_modalities: tuple[str, ...] = TEXT_IN
    output_modalities: tuple[str, ...] = ("text",)
    variants: dict[str, Variant] = field(default_factory=dict)

    @property
    def family(self) -> str:
        return model_family(self.id)

    def reasoning_efforts(self) -> list[str]:
        if not self.reasoning:
            return []
        efforts = []
        low, high = self.variants.get("low"), self.variants.get("high")
        if low and not low.disabled:
            efforts.append("low")
        efforts.append("medium")
        if high and not high.disabled:
            efforts.append("high")
        return efforts

    def card(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "object": "model",
            "created": 0,
            "owned_by": "antigravity",
            "name": self.name,
            "family": self.family,
            "reasoning": self.reasoning,
            "reasoning_efforts": self.reasoning_efforts(),
            "limit": {"context": self.context, "output": self.output},
            "modalities": {"input": list(self.input_modalities), "output": list(self.output_modalities)},
            "attachment": any(m != "text" for m in self.input_modalities),
        }


_LEVELS = {"low": Variant(thinking_level="low"), "high": Variant(thinking_level="high")}
_CLAUDE = {"low": Variant(disabled=True), "high": Variant(disabled=True)}

PUBLIC_MODELS: dict[str, ModelDefinition] = {
    model.id: model
    for model in (
        ModelDefinition("antigravity-gemini-3.8-flash", "Gemini 3.8 Flash (Antigravity)", True, 1_048_576, 65_536, variants=_LEVELS),
        ModelDefinition("antigravity-gemini-3.7-flash", "Gemini 3.7 Flash (Antigravity)", True, 1_048_576, 65_536, variants=_LEVELS),
        ModelDefinition("antigravity-gemini-3.6-flash", "Gemini 3.6 Flash (Antigravity)", True, 1_048_576, 65_536, variants=_LEVELS),
        ModelDefinition("antigravity-gemini-3.5-flash", "Gemini 3.5 Flash (Antigravity)", True, 1_048_576, 65_536, variants=_LEVELS),
        ModelDefinition("antigravity-gemini-3.1-pro", "Gemini 3.1 Pro (Antigravity)", True, 1_048_576, 65_535, variants=_LEVELS),
        ModelDefinition("antigravity-claude-sonnet-4-6-thinking", "Claude Sonnet 4.6 Thinking (Antigravity)", True, 250_000, 64_000, variants=_CLAUDE),
        ModelDefinition("antigravity-claude-opus-4-6-thinking", "Claude Opus 4.6 Thinking (Antigravity)", True, 250_000, 64_000, variants=_CLAUDE),
        ModelDefinition("antigravity-gemini-3.1-flash-image", "Gemini 3.1 Flash Image (Antigravity)", False, 66_000, 33_000, ("text", "image"), ("text", "image")),
        ModelDefinition("antigravity-gpt-oss-120b-medium", "GPT-OSS 120B Medium (Antigravity)", True, 131_072, 32_768),
    )
}
DEFAULT_MODEL = "antigravity-gemini-3.5-flash"

ALIASES = {
    "gemini-3.1-pro-low": "gemini-3.1-pro", "gemini-3.1-pro-high": "gemini-3.1-pro",
    "gemini-3-flash-low": "gemini-3-flash", "gemini-3-flash-medium": "gemini-3-flash",
    "gemini-3-flash-high": "gemini-3-flash",
    "gemini-3.5-flash-low": "gemini-3.5-flash", "gemini-3.5-flash-medium": "gemini-3.5-flash",
    "gemini-3.5-flash-high": "gemini-3.5-flash",
    "gemini-3.6-flash-low": "gemini-3.6-flash", "gemini-3.6-flash-medium": "gemini-3.6-flash",
    "gemini-3.6-flash-high": "gemini-3.6-flash",
    "gemini-3.7-flash-low": "gemini-3.7-flash", "gemini-3.7-flash-medium": "gemini-3.7-flash",
    "gemini-3.7-flash-high": "gemini-3.7-flash",
    "gemini-3.8-flash-low": "gemini-3.8-flash", "gemini-3.8-flash-medium": "gemini-3.8-flash",
    "gemini-3.8-flash-high": "gemini-3.8-flash",
    "gemini-claude-opus-4-6-thinking-low": "claude-opus-4-6-thinking",
    "gemini-claude-opus-4-6-thinking-medium": "claude-opus-4-6-thinking",
    "gemini-claude-opus-4-6-thinking-high": "claude-opus-4-6-thinking",
    "gemini-claude-sonnet-4-6-thinking-low": "claude-sonnet-4-6",
    "gemini-claude-sonnet-4-6-thinking-medium": "claude-sonnet-4-6",
    "gemini-claude-sonnet-4-6-thinking-high": "claude-sonnet-4-6",
    "gemini-claude-sonnet-4-6": "claude-sonnet-4-6",
    "claude-sonnet-4-6-thinking": "claude-sonnet-4-6",
    "claude-sonnet-4-6-thinking-low": "claude-sonnet-4-6",
    "claude-sonnet-4-6-thinking-medium": "claude-sonnet-4-6",
    "claude-sonnet-4-6-thinking-high": "claude-sonnet-4-6",
    "gpt-oss-120b": "gpt-oss-120b-medium",
}

GEMINI_35_FLASH = {"low": "gemini-3.5-flash-extra-low", "medium": "gemini-3.5-flash-low", "high": "gemini-3-flash-agent"}
THINKING_BUDGETS = {
    "claude": {"low": 8192, "medium": 16384, "high": 32768},
    "gemini-2.5-pro": {"low": 8192, "medium": 16384, "high": 32768},
    "gemini-2.5-flash": {"low": 6144, "medium": 12288, "high": 24576},
    "default": {"low": 4096, "medium": 8192, "high": 16384},
}

TIER_RE = re.compile(r"-(minimal|low|medium|high)$", re.IGNORECASE)
PREFIX_RE = re.compile(r"^antigravity-", re.IGNORECASE)
GEMINI_3_PRO_RE = re.compile(r"^gemini-3(?:\.\d+)?-pro", re.IGNORECASE)
GEMINI_3_FLASH_RE = re.compile(r"^gemini-3(?:\.\d+)?-flash", re.IGNORECASE)
IMAGE_RE = re.compile(r"image|imagen", re.IGNORECASE)


@dataclass(frozen=True)
class Resolved:
    actual_model: str
    thinking_level: str | None = None
    thinking_budget: int | None = None
    tier: str | None = None
    is_thinking: bool = False
    is_image: bool = False


def model_family(model: str) -> str:
    lower = model.lower()
    if "claude" in lower:
        return "claude"
    if "gpt-oss" in lower:
        return "gpt-oss"
    if "image" in lower or "imagen" in lower:
        return "gemini-image"
    if "flash" in lower:
        return "gemini-flash"
    return "gemini-pro"


def _supports_tiers(model: str) -> bool:
    lower = model.lower()
    return "gemini-3" in lower or "gemini-2.5" in lower or ("claude" in lower and "thinking" in lower)


def _tier_of(model: str) -> str | None:
    if not _supports_tiers(model):
        return None
    match = TIER_RE.search(model)
    return match.group(1).lower() if match else None


def _flash_budget(tier: str | None, high: int = 10_000) -> int:
    return {"low": 1_000, "high": high}.get(tier or "", 4_000)


def _budget_family(model: str) -> str:
    if "claude" in model:
        return "claude"
    if "gemini-2.5-pro" in model:
        return "gemini-2.5-pro"
    if "gemini-2.5-flash" in model:
        return "gemini-2.5-flash"
    return "default"


def resolve_with_tier(requested: str) -> Resolved:
    is_prefixed = bool(PREFIX_RE.match(requested))
    bare = PREFIX_RE.sub("", requested)
    tier = _tier_of(bare)
    base = TIER_RE.sub("", bare) if tier else bare
    is_image = bool(IMAGE_RE.search(bare))
    lower_base = base.lower()

    if re.match(r"^gemini-3\.1-pro", lower_base):
        return Resolved(
            "gemini-pro-agent" if tier == "high" else "gemini-3.1-pro-low",
            thinking_budget=10_001 if tier == "high" else 1_001, tier=tier, is_thinking=True,
        )
    if re.match(r"^gemini-3\.5-flash", lower_base):
        return Resolved(GEMINI_35_FLASH.get(tier or "medium", GEMINI_35_FLASH["medium"]),
                        thinking_budget=_flash_budget(tier), tier=tier or "medium", is_thinking=True)
    for version, high in (("3.6", 10_000), ("3.7", -1), ("3.8", -1)):
        if re.match(rf"^gemini-{re.escape(version)}-flash", lower_base):
            chosen = tier if tier in ("low", "medium", "high") else "medium"
            return Resolved(f"gemini-{version}-flash-{chosen}", thinking_budget=_flash_budget(tier, high),
                            tier=tier or "medium", is_thinking=True)
    if re.match(r"^gpt-oss-120b(?:-medium)?$", lower_base):
        return Resolved("gpt-oss-120b-medium", thinking_budget=8192, is_thinking=True)

    is_gemini3 = bare.lower().startswith("gemini-3")
    skip_alias = is_prefixed and is_gemini3
    if skip_alias:
        actual = bare
        if (GEMINI_3_PRO_RE.match(bare) or GEMINI_3_FLASH_RE.match(bare)) and not tier and not is_image:
            actual = f"{bare}-{'low' if GEMINI_3_PRO_RE.match(bare) else 'medium'}"
    else:
        actual = ALIASES.get(bare) or ALIASES.get(base) or base
    lower_actual = actual.lower()
    is_thinking = "thinking" in lower_actual or "gemini-3" in lower_actual or "gemini-2.5" in lower_actual
    if is_image:
        return Resolved(actual, is_image=True)
    effective_gemini3 = "gemini-3" in lower_actual
    lower_bare = bare.lower()
    claude_thinking = (
        ("claude" in lower_actual and "thinking" in lower_actual)
        or ("claude" in lower_bare and "thinking" in lower_bare)
        or lower_bare == "gemini-claude-sonnet-4-6"
    )
    if not tier:
        if effective_gemini3:
            return Resolved(actual, thinking_level="low", is_thinking=True)
        if claude_thinking:
            return Resolved(actual, thinking_budget=1024, is_thinking=True)
        return Resolved(actual, is_thinking=is_thinking)
    if effective_gemini3:
        return Resolved(actual, thinking_level=tier, tier=tier, is_thinking=True)
    if claude_thinking:
        return Resolved(actual, thinking_budget=1024, tier=tier, is_thinking=True)
    budgets = THINKING_BUDGETS[_budget_family(lower_actual)]
    return Resolved(actual, thinking_budget=budgets.get(tier), tier=tier, is_thinking=is_thinking)


def resolve_for_antigravity(requested: str) -> Resolved:
    """`resolveModelForHeaderStyle(model, 'antigravity')`."""
    if "gemini-3" not in requested.lower():
        return resolve_with_tier(requested)
    transformed = re.sub(r"-preview-customtools$", "", requested, flags=re.IGNORECASE)
    transformed = re.sub(r"-preview$", "", transformed, flags=re.IGNORECASE)
    transformed = PREFIX_RE.sub("", transformed)
    is_pro = bool(GEMINI_3_PRO_RE.match(transformed))
    is_flash = bool(GEMINI_3_FLASH_RE.match(transformed))
    has_tier = bool(TIER_RE.search(transformed))
    is_image = bool(IMAGE_RE.search(transformed))
    is_35 = bool(re.match(r"^gemini-3\.5-flash", TIER_RE.sub("", transformed), re.IGNORECASE))
    if (is_pro or is_flash) and not is_35 and not has_tier and not is_image:
        transformed = f"{transformed}-{'low' if is_pro else 'medium'}"
    return resolve_with_tier(f"antigravity-{transformed}")


def reasoning_variant(model: str, effort: str | None) -> Variant | None:
    """Validate `reasoning_effort` against the model's advertised variants."""
    if not effort or effort == "medium":
        return None
    definition = PUBLIC_MODELS.get(model)
    efforts = definition.reasoning_efforts() if definition else []
    if effort not in efforts:
        raise UnsupportedReasoningEffortError(model, effort)
    return definition.variants.get(effort) if definition else None


def resolve(requested: str, reasoning_effort: str | None = None) -> Resolved:
    """The wire model and thinking config for one request (`gateway.chat`)."""
    base = resolve_for_antigravity(requested)
    variant = reasoning_variant(requested, reasoning_effort)
    if variant is None:
        return base
    stripped = Resolved(base.actual_model, tier=base.tier, is_thinking=base.is_thinking, is_image=base.is_image)
    if variant.thinking_level:
        return Resolved(**{**stripped.__dict__, "thinking_level": variant.thinking_level})
    if variant.thinking_budget is not None:
        return Resolved(**{**stripped.__dict__, "thinking_budget": variant.thinking_budget})
    return base


def public_models() -> list[dict[str, Any]]:
    return [model.card() for model in PUBLIC_MODELS.values()]


__all__ = [
    "DEFAULT_MODEL",
    "PUBLIC_MODELS",
    "ModelDefinition",
    "Resolved",
    "Variant",
    "model_family",
    "public_models",
    "reasoning_variant",
    "resolve",
    "resolve_for_antigravity",
    "resolve_with_tier",
]
