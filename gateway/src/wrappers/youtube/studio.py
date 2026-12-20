"""YouTube Studio's own JSON: the calls the wrapper makes and how their answers read.

Pure - no browser here - so every parser is tested against a response captured
from a real Studio session (`tests/fixtures/youtube/`). The browser side is
`client.py`.

The split the wrapper is built on: Studio is *driven* through its UI, the way a
person uses it, and *read* through the JSON its own pages fetch. The JSON is
the same data Studio renders, without the layout in between, so a reading
survives a redesign that moves a number around the page; and a write is never
called done until a read says it landed.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

STUDIO = "https://studio.youtube.com"
WATCH = "https://www.youtube.com/watch?v="
SHORTS = "https://www.youtube.com/shorts/"

# Exactly the mask Studio's Content page sends (captured 2026-10-07). Asking for
# what Studio asks for keeps the request one Studio itself would make.
VIDEO_MASK: dict[str, Any] = {
    key: True
    for key in ["channelId", "videoId", "lengthSeconds", "origin", "status", "title", "draftStatus", "watchUrl", "shareUrl", "timeCreatedSeconds", "timePublishedSeconds", "privacy", "contentType", "description", "inlineEditProcessingStatus", "videoDurationMs", "unlistedExpired", "isPaygated"]
} | {
    key: {"all": True}
    for key in ["livestream", "premiere", "thumbnailDetails", "permissions", "features", "alteredContentSettings", "responseStatus", "statusDetails", "titleDetails", "descriptionDetails", "publicMetrics", "audienceRestriction", "releaseInfo", "allRestrictions", "videoResolutions", "monetization", "videoPrechecks", "mfkSettings", "selfCertification", "visibility", "shorts", "publicShorts", "scheduledPublishingDetails", "privateShare", "sponsorsOnly", "regionalInfos"]
}

# Runs inside a signed-in Studio tab. Studio authenticates its own API calls
# with a SAPISIDHASH of the page's cookie, the API key and client context it
# was served, and - for a brand channel - the delegated page id; this makes
# the same call the page would, from the page, so no secret ever leaves it.
INNERTUBE_JS = r"""
async ([endpoint, body]) => {
  const cfg = (window.ytcfg && (window.ytcfg.data_ || {})) || {};
  const get = (k) => (window.ytcfg && window.ytcfg.get ? window.ytcfg.get(k) : cfg[k]);
  const cookie = (name) => {
    const hit = document.cookie.split('; ').find((c) => c.startsWith(name + '='));
    return hit ? decodeURIComponent(hit.slice(name.length + 1)) : null;
  };
  const sapisid = cookie('SAPISID') || cookie('__Secure-3PAPISID');
  if (!sapisid) return { error: 'signed_out', status: 401 };
  const origin = 'https://studio.youtube.com';
  const ts = Math.floor(Date.now() / 1000);
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${ts} ${sapisid} ${origin}`));
  const hash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  const context = JSON.parse(JSON.stringify(get('INNERTUBE_CONTEXT') || {}));
  const channel = get('CHANNEL_ID');
  if (channel) {
    context.user = Object.assign({}, context.user || {}, {
      delegationContext: { externalChannelId: channel, roleType: { channelRoleType: 'CREATOR_CHANNEL_ROLE_TYPE_OWNER' } },
    });
  }
  const headers = {
    'content-type': 'application/json',
    authorization: `SAPISIDHASH ${ts}_${hash}`,
    'x-origin': origin,
    'x-goog-authuser': String(get('SESSION_INDEX') ?? 0),
  };
  const pageId = get('DELEGATED_SESSION_ID');
  if (pageId) headers['x-goog-pageid'] = String(pageId);
  const key = get('INNERTUBE_API_KEY');
  const url = `${origin}/youtubei/v1/${endpoint}?alt=json${key ? `&key=${key}` : ''}`;
  const response = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(Object.assign({ context }, body)) });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  return { status: response.status, json, text: json ? null : text.slice(0, 500) };
}
"""

# What the page says it is: the channel Studio has open, and whether a person
# is being asked to prove who they are.
PAGE_STATE_JS = r"""
() => {
  const get = (k) => (window.ytcfg && window.ytcfg.get ? window.ytcfg.get(k) : null);
  const m = location.pathname.match(/\/channel\/(UC[\w-]{22})/);
  return {
    url: location.href,
    // Only Studio's own config says which channel is open: a "you don't have
    // permission" page keeps the asked-for id in its URL.
    channel_id: get('CHANNEL_ID') || null,
    url_channel_id: m ? m[1] : null,
    delegated: get('DELEGATED_SESSION_ID') || null,
    session_index: get('SESSION_INDEX') ?? null,
    logged_in: get('LOGGED_IN'),
  };
}
"""

CHANNEL_ID = re.compile(r"^UC[\w-]{22}$")
VIDEO_ID = re.compile(r"^[\w-]{11}$")
VIDEO_LINK = re.compile(r"(?:youtu\.be/|/shorts/|/video/|[?&]v=)([\w-]{11})")


def video_id_from(text: str | None) -> str | None:
    """A video id out of any Studio, watch, shorts or youtu.be link."""
    if not text:
        return None
    match = VIDEO_LINK.search(text)
    return match.group(1) if match else None


# ── Enumerations ─────────────────────────────────────────────────────────────

PRIVACY = {
    "VIDEO_PRIVACY_PUBLIC": "public",
    "VIDEO_PRIVACY_UNLISTED": "unlisted",
    "VIDEO_PRIVACY_PRIVATE": "private",
}


def _tail(value: Any, prefix: str) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    return value.removeprefix(prefix).lower() or None


def _int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _seconds(value: Any) -> int | None:
    number = _int(value)
    return number if number else None


# ── Videos ───────────────────────────────────────────────────────────────────


def checks_of(video: dict[str, Any]) -> dict[str, Any]:
    """Copyright, ad-suitability and restriction checks, as Studio reports them."""
    prechecks = video.get("videoPrechecks") or {}
    monetized = prechecks.get("videoUploadChecksMonetized") or {}
    summary = (monetized.get("checksSummary") or {}).get("status")
    copyright_status = (monetized.get("copyrightCheck") or {}).get("checkStatus")
    restrictions = video.get("allRestrictions") or {}
    severity = (restrictions.get("summary") or {}).get("severity")
    reasons = [
        str(item.get("reason") or item.get("type") or item)
        for item in (restrictions.get("restrictions") or [])
        if item
    ]
    return {
        "summary": _tail(summary, "UPLOAD_CHECKS_DATA_SUMMARY_STATUS_"),
        "copyright": _tail(copyright_status, "UPLOAD_CHECKS_DATA_COPYRIGHT_STATUS_"),
        "copyright_done": prechecks.get("copyrightPrechecksDone"),
        "severity": _tail(severity, "VIDEO_RESTRICTIONS_SEVERITY_"),
        "restrictions": reasons,
        "restricted": bool(reasons)
        or (severity not in (None, "VIDEO_RESTRICTIONS_SEVERITY_UNSPECIFIED", "VIDEO_RESTRICTIONS_SEVERITY_NONE")),
    }


def parse_video(video: dict[str, Any]) -> dict[str, Any]:
    """One `creator/*_videos` entry as the wrapper reports a video."""
    video_id = str(video.get("videoId") or "")
    visibility = video.get("visibility") or {}
    effective = visibility.get("effectiveStatus") or ""
    draft = "DRAFT" in effective or "DRAFT" in str(visibility.get("userSetVisibility") or "")
    content_type = str(video.get("contentType") or "")
    shorts = video.get("shorts") or {}
    is_short = "SHORTS" in content_type or bool(shorts.get("isShortsRenderable"))
    metrics = video.get("publicMetrics") or {}
    mfk = video.get("mfkSettings") or {}
    audience = video.get("audienceRestriction") or {}
    altered = video.get("alteredContentSettings") or {}
    scheduled = video.get("scheduledPublishingDetails") or {}
    thumbnails = ((video.get("thumbnailDetails") or {}).get("thumbnails")) or []
    status = _tail(video.get("status"), "VIDEO_STATUS_")
    return {
        "video_id": video_id,
        "channel_id": video.get("channelId"),
        "title": video.get("title"),
        "description": video.get("description"),
        "privacy": PRIVACY.get(str(video.get("privacy") or "")),
        "visibility": _tail(effective, "VIDEO_VISIBILITY_STATUS_"),
        "draft": draft,
        "status": status,
        "processing": status not in (None, "processed", "failed", "rejected", "deleted"),
        "failed": status in ("failed", "rejected"),
        "checks": checks_of(video),
        "is_short": is_short,
        "content_type": _tail(content_type, "CREATOR_CONTENT_TYPE_"),
        "duration_seconds": (_int(video.get("videoDurationMs")) or 0) / 1000 or _int(video.get("lengthSeconds")),
        "created_at": _seconds(video.get("timeCreatedSeconds")),
        "published_at": _seconds(video.get("timePublishedSeconds")),
        "scheduled_at": _seconds(scheduled.get("scheduledPublishTimeSeconds") or scheduled.get("publishTimeSeconds")),
        "made_for_kids": {"VIDEO_MADE_FOR_KIDS_MFK": True, "VIDEO_MADE_FOR_KIDS_NOT_MFK": False}.get(
            str(mfk.get("effectiveMfk") or "")
        ),
        "age_restricted": "AGE" in str(audience.get("effectiveRating") or "")
        and "ALL" not in str(audience.get("effectiveRating") or ""),
        "altered_content": altered.get("hasAlteredContent", altered.get("alteredContent")),
        "views": _int(metrics.get("externalViewCount")),
        "likes": _int(metrics.get("likeCount")),
        "comments": _int(metrics.get("commentCount")),
        "url": (SHORTS if is_short else WATCH) + video_id if video_id else None,
        "thumbnail_url": thumbnails[-1].get("url") if thumbnails else None,
        "monetization": _tail(
            ((video.get("monetization") or {}).get("adMonetization") or {}).get("effectiveStatus"),
            "VIDEO_MONETIZING_STATUS_",
        ),
    }


def videos_of(response: dict[str, Any]) -> list[dict[str, Any]]:
    return [parse_video(video) for video in response.get("videos") or [] if isinstance(video, dict)]


def get_videos_body(video_ids: list[str]) -> dict[str, Any]:
    return {"videoIds": video_ids, "mask": VIDEO_MASK, "criticalRead": False}


def list_videos_body(channel_id: str, *, page_size: int = 30, shorts: bool | None = None) -> dict[str, Any]:
    operands: list[dict[str, Any]] = [
        {"channelIdIs": {"value": channel_id}},
        {"videoOriginIs": {"value": "VIDEO_ORIGIN_UPLOAD"}},
    ]
    if shorts is True:
        operands.append({"contentTypeIs": {"value": "CREATOR_CONTENT_TYPE_SHORTS"}})
    elif shorts is False:
        operands.append({"not": {"operand": {"contentTypeIs": {"value": "CREATOR_CONTENT_TYPE_SHORTS"}}}})
    return {
        "filter": {"and": {"operands": operands}},
        "order": "VIDEO_ORDER_DISPLAY_TIME_DESC",
        "pageSize": page_size,
        "mask": VIDEO_MASK,
    }


# ── Analytics ────────────────────────────────────────────────────────────────
#
# Studio's analytics answers, whatever screen asked, are result tables:
# `dimensionColumns` (what a row is: a video, a day, a traffic source, a
# country) beside `metricColumns` (views, impressions, CTR, watch time...),
# column-major. They are flattened here *generically* - by the metric names
# Studio itself sends - so a metric YouTube adds tomorrow is recorded the day
# it appears instead of being dropped by a parser that never heard of it.


def _column_values(column: dict[str, Any]) -> list[Any]:
    for kind in (
        "counts", "milliseconds", "doubles", "percentages", "values", "strings", "ints", "durations",
        "dateIds", "enumValues", "videoIds", "channelIds", "ids",
    ):
        holder = column.get(kind)
        if isinstance(holder, dict) and isinstance(holder.get("values"), list):
            values = list(holder["values"])
            if kind == "milliseconds":
                return [None if v is None else float(v) / 1000 for v in values]
            return values
        if isinstance(holder, list):
            return list(holder)
    return []


def _metric_name(column: dict[str, Any]) -> str:
    metric = column.get("metric") or {}
    if "metric" in metric:  # getTypicalPerformance nests one level deeper
        metric = metric["metric"]
    name = str(metric.get("type") or "UNKNOWN")
    return name + ("_SECONDS" if "milliseconds" in column else "")


def _dimension_name(column: dict[str, Any]) -> str:
    return str((column.get("dimension") or {}).get("type") or "UNKNOWN")


def _table(raw: dict[str, Any]) -> dict[str, Any] | None:
    metrics = [m for m in raw.get("metricColumns") or [] if isinstance(m, dict)]
    if not metrics:
        return None
    dimensions = [d for d in raw.get("dimensionColumns") or [] if isinstance(d, dict)]
    metric_values = {_metric_name(m): _column_values(m) for m in metrics}
    dimension_values = {_dimension_name(d): _column_values(d) for d in dimensions}
    length = max((len(v) for v in [*metric_values.values(), *dimension_values.values()]), default=0)
    rows = []
    for index in range(length):
        row: dict[str, Any] = {}
        for name, values in [*dimension_values.items(), *metric_values.items()]:
            row[name] = values[index] if index < len(values) else None
        rows.append(row)
    return {"dimensions": list(dimension_values), "metrics": list(metric_values), "rows": rows}


def _walk(node: Any, path: str, found: list[tuple[str, dict[str, Any]]]) -> None:
    if isinstance(node, dict):
        if "metricColumns" in node:
            found.append((path, node))
            return
        label = node.get("key") if isinstance(node.get("key"), str) else None
        for key, value in node.items():
            _walk(value, f"{path}.{label}" if label and key == "value" else path, found)
    elif isinstance(node, list):
        for item in node:
            _walk(item, path, found)


def flatten_analytics(responses: list[dict[str, Any]]) -> dict[str, Any]:
    """Every result table in a set of Studio answers.

    `sections` holds the single-row, dimensionless tables (the headline numbers:
    views, watch time, subscribers, impressions, CTR...) under the key Studio
    filed them under - `DASHBOARD_FACT_ANALYTICS_CURRENT` beside `..._TYPICAL`
    and `..._LIFETIME_SUBSCRIBERS`, which hold the same metric names and mean
    different things. `totals` is the current reading only: a section named
    typical, lifetime or a comparison never feeds it. `tables` holds the rest -
    per day, per traffic source, per country, retention by position - as rows.
    Keys are Studio's own names.
    """
    sections: dict[str, dict[str, Any]] = {}
    tables: list[dict[str, Any]] = []
    for response in responses:
        found: list[tuple[str, dict[str, Any]]] = []
        _walk(response.get("body") if "body" in response else response, response.get("endpoint", ""), found)
        for path, raw in found:
            table = _table(raw)
            if table is None:
                continue
            source = path.strip(".") or "result"
            if not table["dimensions"] and len(table["rows"]) == 1:
                section = sections.setdefault(source, {})
                for name, value in table["rows"][0].items():
                    if value is not None:
                        section.setdefault(name, value)
            elif table["rows"]:
                tables.append({"source": source, **table})
    totals: dict[str, Any] = {}
    for source, values in sections.items():
        if NOT_CURRENT.search(source):
            continue
        for name, value in values.items():
            totals.setdefault(name, value)
    return {"totals": totals, "sections": sections, "tables": tables}


# Sections that hold a comparison, not this period's reading.
NOT_CURRENT = re.compile(r"TYPICAL|LIFETIME|PREVIOUS|COMPARISON|BASELINE", re.IGNORECASE)


# Studio's metric names for the numbers the lab keeps in columns. Anything not
# here still travels in `totals` and the raw capture.
HEADLINE = {
    "views": ("EXTERNAL_VIEWS", "VIEWS"),
    "watch_seconds": ("EXTERNAL_WATCH_TIME_SECONDS", "WATCH_TIME_SECONDS"),
    "subscribers_net": ("SUBSCRIBERS_NET_CHANGE",),
    "subscribers_gained": ("SUBSCRIBERS_GAINED",),
    "impressions": ("VIDEO_THUMBNAIL_IMPRESSIONS", "IMPRESSIONS"),
    "ctr": ("VIDEO_THUMBNAIL_IMPRESSIONS_VTR", "IMPRESSIONS_CTR"),
    "average_view_seconds": ("AVERAGE_WATCH_TIME_SECONDS", "AVERAGE_WATCH_TIME", "AVERAGE_VIEW_DURATION_SECONDS"),
    "average_view_percent": ("AVERAGE_WATCH_PERCENTAGE",),
    "likes": ("RATINGS_LIKES", "LIKES"),
    "earnings_usd": ("TOTAL_ESTIMATED_EARNINGS",),
    "comments": ("TOTAL_COMMENTS", "COMMENTS"),
    "shares": ("SHARINGS",),
    "dislikes": ("RATINGS_DISLIKES",),
    "subscribers_lost": ("SUBSCRIBERS_LOST",),
    "unique_viewers": ("ESTIMATED_UNIQUE_VIEWERS",),
    "new_viewers": ("NEW_VIEWERS",),
    "returning_viewers": ("RETURNING_VIEWERS",),
    "shorts_feed_impressions": ("SHORTS_FEED_IMPRESSIONS",),
    "shorts_viewed_rate": ("SHORTS_FEED_IMPRESSIONS_VTR",),
    "engaged_views": ("ENGAGED_VIEWS",),
}


def headline(totals: dict[str, Any]) -> dict[str, float | None]:
    out: dict[str, float | None] = {}
    for name, keys in HEADLINE.items():
        value = next((totals[key] for key in keys if totals.get(key) is not None), None)
        try:
            out[name] = None if value is None else float(value)
        except (TypeError, ValueError):
            out[name] = None
    return out


# ── Channels ────────────────────────────────────────────────────────────────


def text_of(node: Any) -> str | None:
    if isinstance(node, str):
        return node
    if isinstance(node, dict):
        if isinstance(node.get("simpleText"), str):
            return node["simpleText"]
        runs = node.get("runs")
        if isinstance(runs, list):
            return "".join(str(run.get("text", "")) for run in runs if isinstance(run, dict)) or None
    return None


AUTHUSER = re.compile(r"[?&]authuser=(\d+)")


def with_next(url: str, next_url: str) -> str:
    """`url` (a YouTube sign-in link) with its `next` replaced by `next_url`."""
    parts = urlsplit(urljoin("https://www.youtube.com/", url))
    query = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != "next"]
    query.append(("next", next_url))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ""))


def channels_from_switcher(payload: Any) -> list[dict[str, Any]]:
    """Every channel an account-switcher answer names.

    Two shapes carry the same `accountItem`: YouTube's account switcher
    (`getAccountSwitcherEndpoint`, one item per *Google account* signed in to
    the profile - a profile can hold several, told apart by `authuser`) and
    the "All channels" page (`/channel_switcher`, `accountItemRenderer`, one
    item per channel that Google account manages, brand channels included).
    Each item's endpoint carries what switching to it takes: the sign-in URL
    with its `authuser`, and for a brand channel the `pageId`. The channel id
    is the offline cache key with `UC` in front.
    """
    channels: list[dict[str, Any]] = []

    def visit(node: Any) -> None:
        if isinstance(node, dict):
            item = node.get("accountItem") or node.get("accountItemRenderer")
            if isinstance(item, dict) and item.get("accountName") is not None:
                tokens = ((item.get("serviceEndpoint") or {}).get("selectActiveIdentityEndpoint") or {}).get(
                    "supportedTokens"
                ) or []

                def token(kind: str, key: str) -> Any:
                    return next(
                        (t[kind].get(key) for t in tokens if isinstance(t, dict) and isinstance(t.get(kind), dict)),
                        None,
                    )

                cache_key = token("offlineCacheKeyToken", "clientCacheKey")
                signin = token("accountSigninToken", "signinUrl")
                authuser = AUTHUSER.search(signin or "")
                thumbnails = ((item.get("accountPhoto") or {}).get("thumbnails")) or []
                channel_id = None
                if cache_key:
                    channel_id = cache_key if str(cache_key).startswith("UC") else f"UC{cache_key}"
                channels.append(
                    {
                        "title": (text_of(item.get("accountName")) or "").strip() or None,
                        "handle": text_of(item.get("channelHandle")),
                        "channel_id": channel_id,
                        "page_id": token("pageIdToken", "pageId"),
                        "authuser": int(authuser.group(1)) if authuser else None,
                        "signin_url": signin,
                        "byline": text_of(item.get("accountByline")),
                        "selected": bool(item.get("isSelected")),
                        "has_channel": item.get("hasChannel", True),
                        "avatar_url": thumbnails[-1].get("url") if thumbnails else None,
                    }
                )
                return
            for value in node.values():
                visit(value)
        elif isinstance(node, list):
            for value in node:
                visit(value)

    visit(payload)
    return [channel for channel in channels if channel["has_channel"] is not False]


def strip_xssi(text: str) -> str:
    return text.removeprefix(")]}'").lstrip()


# ── Analytics queries ───────────────────────────────────────────────────────
#
# Studio's dashboard call (`creator/get_channel_dashboard`) runs whatever
# analytics queries it is handed - metrics x dimensions, restricted to a
# channel or a video, over a time range - and answers each as a result table.
# The Analytics screens render nothing in an automated Firefox (blank, no data
# requested; seen 2026-10-07), so the wrapper asks the same questions directly.
# Metric names come from Studio itself: the dashboard's own query and the
# "Advanced mode" link (EXTERNAL_VIEWS, EXTERNAL_WATCH_TIME, SUBSCRIBERS_NET_CHANGE,
# TOTAL_ESTIMATED_EARNINGS, VIDEO_THUMBNAIL_IMPRESSIONS, ..._VTR). One query per
# table, so a name Studio refuses costs that table, never the reading.

TOTALS = {
    "TOTALS": ["EXTERNAL_VIEWS", "EXTERNAL_WATCH_TIME", "SUBSCRIBERS_NET_CHANGE"],
    "TOTALS_REACH": ["VIDEO_THUMBNAIL_IMPRESSIONS", "VIDEO_THUMBNAIL_IMPRESSIONS_VTR"],
    # Shorts are reached through the feed, not a thumbnail: impressions there,
    # and "viewed vs swiped away" - the share of feed impressions watched.
    "TOTALS_SHORTS": ["SHORTS_FEED_IMPRESSIONS", "SHORTS_FEED_IMPRESSIONS_VTR", "ENGAGED_VIEWS"],
    "TOTALS_WATCH": ["AVERAGE_WATCH_TIME", "AVERAGE_WATCH_PERCENTAGE"],
    "TOTALS_ENGAGEMENT": ["RATINGS_LIKES", "RATINGS_DISLIKES", "TOTAL_COMMENTS", "SHARINGS"],
    "TOTALS_SUBSCRIBERS": ["SUBSCRIBERS_GAINED", "SUBSCRIBERS_LOST"],
    "TOTALS_VIEWERS": ["ESTIMATED_UNIQUE_VIEWERS", "NEW_VIEWERS", "RETURNING_VIEWERS"],
    "TOTALS_EARNINGS": ["TOTAL_ESTIMATED_EARNINGS"],
}
BREAKDOWNS = {
    "BY_DAY": ("DAY", ["EXTERNAL_VIEWS", "EXTERNAL_WATCH_TIME", "SUBSCRIBERS_NET_CHANGE", "VIDEO_THUMBNAIL_IMPRESSIONS"]),
    "BY_TRAFFIC_SOURCE": ("TRAFFIC_SOURCE_TYPE", ["EXTERNAL_VIEWS", "EXTERNAL_WATCH_TIME"]),
    "BY_TRAFFIC_DETAIL": ("TRAFFIC_SOURCE_DETAIL", ["EXTERNAL_VIEWS"]),
    "BY_COUNTRY": ("COUNTRY", ["EXTERNAL_VIEWS", "EXTERNAL_WATCH_TIME"]),
    "BY_AGE": ("VIEWER_AGE", ["VIEWER_PROMILLE"]),
    "BY_GENDER": ("VIEWER_GENDER", ["VIEWER_PROMILLE"]),
    "BY_DEVICE": ("DEVICE_PLATFORM_TYPE", ["EXTERNAL_VIEWS"]),
    "BY_OS": ("DEVICE_OS_TYPE", ["EXTERNAL_VIEWS"]),
    "BY_PLAYBACK_LOCATION": ("PLAYBACK_LOCATION_TYPE", ["EXTERNAL_VIEWS"]),
    "BY_SUBSCRIBED": ("SUBSCRIBED_TO_UPLOADER_STATE", ["EXTERNAL_VIEWS"]),
    "BY_CONTENT_TYPE": ("CREATOR_CONTENT_TYPE", ["EXTERNAL_VIEWS"]),
    "BY_HOUR_OF_WEEK": ("HOUR_OF_WEEK", ["EXTERNAL_VIEWS"]),
}
VIDEO_ONLY: dict[str, tuple[str, list[str]]] = {}
CHANNEL_ONLY = {
    "TOP_VIDEOS": (
        "VIDEO",
        ["EXTERNAL_VIEWS", "VIDEO_THUMBNAIL_IMPRESSIONS", "VIDEO_THUMBNAIL_IMPRESSIONS_VTR", "AVERAGE_WATCH_PERCENTAGE"],
    ),
}
NO_ORDER = ("DAY", "HOUR_OF_WEEK")


def _date_id(day: Any) -> int:
    return int(day.strftime("%Y%m%d"))


def analytics_queries(channel_id: str, *, video_id: str | None, start: Any, end: Any) -> dict[str, dict[str, Any]]:
    """Every query the wrapper asks, keyed by the name its table is filed under.

    `start` is inclusive and `end` exclusive, both dates; a video's queries
    restrict to that video as well as its channel.
    """
    restricts: list[dict[str, Any]] = [{"dimension": {"type": "USER"}, "inValues": [channel_id]}]
    if video_id:
        restricts.append({"dimension": {"type": "VIDEO"}, "inValues": [video_id]})
    time_range = {"dateIdRange": {"inclusiveStart": _date_id(start), "exclusiveEnd": _date_id(end)}}

    def query(dimensions: list[str], metrics: list[str], *, order: str | None = None, size: int | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {
            "dimensions": [{"type": d} for d in dimensions],
            "metrics": [{"type": m} for m in metrics],
            "restricts": restricts,
            "orders": [{"metric": {"type": order}, "direction": "ANALYTICS_ORDER_DIRECTION_DESC"}] if order else [],
            "timeRange": time_range,
            "currency": "USD",
            "returnDataInNewFormat": True,
            "limitedToBatchedData": False,
        }
        if size:
            body["limit"] = {"pageSize": size, "pageOffset": 0}
        return {"query": body}

    queries = {key: query([], metrics) for key, metrics in TOTALS.items()}
    extra = VIDEO_ONLY if video_id else CHANNEL_ONLY
    for key, (dimension, metrics) in {**BREAKDOWNS, **extra}.items():
        ordered = dimension not in NO_ORDER
        queries[key] = query([dimension], metrics, order=metrics[0] if ordered else None, size=50 if ordered else None)
    return queries


def has_facts(answer: dict[str, Any]) -> bool:
    """Whether a dashboard answer carries the analytics card (it can come late)."""
    return any(card.get("id") == "facts" for card in answer.get("cards") or [] if isinstance(card, dict))


def dashboard_body(channel_id: str, nodes: dict[str, dict[str, Any]]) -> dict[str, Any]:
    return {
        "dashboardParams": {
            "channelId": channel_id,
            "factsAnalyticsParams": {"nodes": [{"key": key, "value": value} for key, value in nodes.items()]},
            "cardProducerTimeout": "CARD_PRODUCER_TIMEOUT_SHORT",
        }
    }


# ── Channel settings ────────────────────────────────────────────────────────


def parse_channel_settings(body: dict[str, Any]) -> dict[str, Any]:
    """`channel_edit/get_channel_page_settings`: what Studio's Customization shows."""
    data = body.get("channelPageSettingsData") or {}
    links = []
    for link in ((data.get("channelLinksInfo") or {}).get("channelLinks")) or []:
        if isinstance(link, dict):
            links.append({"title": link.get("title"), "url": link.get("url") or link.get("navigationEndpoint")})
    return {
        "channel_id": data.get("externalChannelId"),
        "name": ((data.get("brandTitle") or {}).get("original") or "").strip() or None,
        "handle": (data.get("handle") or {}).get("handle"),
        "handle_rate_limited": bool((data.get("handle") or {}).get("isRateLimited")),
        "description": (data.get("description") or {}).get("original"),
        "email": data.get("businessEmail") or None,
        "banner_url": (data.get("banner") or {}).get("fifeUrl"),
        "picture_url": (data.get("userSetProfilePicture") or data.get("defaultProfilePicture") or {}).get("fifeUrl"),
        "url": data.get("vanityUrl"),
        "links": links,
        "name_writable": bool(data.get("titleWriteable")),
        "picture_writable": bool(data.get("profilePictureWriteable")),
        "home_tab": bool((data.get("homeTab") or {}).get("enabled")),
        "playlists": [
            {"id": p.get("playlistId"), "title": p.get("title"), "videos": int(p.get("videosCount") or 0)}
            for p in body.get("playlists") or []
            if isinstance(p, dict)
        ],
    }
