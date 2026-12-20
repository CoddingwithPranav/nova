"""Meta Business Suite's own GraphQL answers, read the way the wrapper reads them.

Pure, and tested against captured answers (`tests/fixtures/facebook/`). The
browser side is `client.py`. As with YouTube Studio, the site is driven
through its UI and read through the data its own pages fetch.

Business Suite answers `/api/graphql/` with *several* JSON documents in one
body - the first with `data`, later ones `$defer`red fragments carrying a
`label` and a `path` - separated by newlines, so a body is split before it is
parsed, and every document kept.
"""

from __future__ import annotations

import json
import re
from typing import Any

BUSINESS = "https://business.facebook.com"
PAGE_ID = re.compile(r"^\d{6,25}$")


def documents(body: str | Any) -> list[dict[str, Any]]:
    """Every JSON document in a GraphQL answer body."""
    if isinstance(body, dict):
        return [body]
    if isinstance(body, list):
        return [item for item in body if isinstance(item, dict)]
    text = str(body or "").removeprefix("for (;;);")
    found: list[dict[str, Any]] = []
    for line in text.replace("\r\n", "\n").split("\n"):
        line = line.strip()
        if not line:
            continue
        try:
            parsed = json.loads(line)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            found.append(parsed)
    return found


def _walk(node: Any, visit: Any) -> None:
    if isinstance(node, dict):
        visit(node)
        for value in node.values():
            _walk(value, visit)
    elif isinstance(node, list):
        for value in node:
            _walk(value, visit)


def pages_from(bodies: list[Any]) -> list[dict[str, Any]]:
    """Every Facebook Page the signed-in person manages, from the scoping selector."""
    pages: dict[str, dict[str, Any]] = {}

    def visit(node: dict[str, Any]) -> None:
        if node.get("scope_type") == "PAGE" and node.get("scope_id"):
            page_id = str(node["scope_id"])
            picture = (node.get("scope_profile_picture") or {}).get("uri")
            pages.setdefault(
                page_id,
                {
                    "page_id": page_id,
                    "name": node.get("scope_name"),
                    "verified": bool(node.get("is_meta_verified")),
                    "avatar_url": picture,
                    "url": f"https://www.facebook.com/{page_id}",
                },
            )

    for body in bodies:
        for document in documents(body):
            _walk(document, visit)
    return list(pages.values())


def person_from(bodies: list[Any]) -> dict[str, Any] | None:
    """The signed-in person's own name and picture, from the scoping selector."""
    found: dict[str, Any] = {}

    def visit(node: dict[str, Any]) -> None:
        section = node.get("user_section")
        if isinstance(section, dict) and section.get("scope_id") and not found:
            found.update(
                {
                    "user_id": str(section["scope_id"]),
                    "name": section.get("scope_name"),
                    "avatar_url": (section.get("scope_profile_picture") or {}).get("uri"),
                }
            )

    for body in bodies:
        for document in documents(body):
            _walk(document, visit)
    return found or None


def numbers_in(bodies: list[Any], keys: tuple[str, ...]) -> dict[str, Any]:
    """The first value found for each key anywhere in a set of answers.

    Insights answers are deeply nested and change shape between screens; the
    metric *names* are what stays, so they are what this reads by.
    """
    out: dict[str, Any] = {}

    def visit(node: dict[str, Any]) -> None:
        for key in keys:
            if key in node and key not in out and isinstance(node[key], (int, float, str)):
                out[key] = node[key]

    for body in bodies:
        for document in documents(body):
            _walk(document, visit)
    return out


# ── Posts ────────────────────────────────────────────────────────────────────
#
# The Content screen's grid is fed by one query
# (`useBizWebUnifiedTableInitialLoad_data_refetchable`): one row per post, its
# identity in `header.entity.entity_info`, and every metric column as a cell
# under `fields` whose `renderer.result.value` is the number. A column Meta
# cannot fill answers an error cell, which reads as None, never 0.

METRIC_NAMES = {
    "reach": "reach",
    "views": "views",
    "viewers": "viewers",
    "new_follows": "follows",
    "net_interactions": "interactions",
    "net_reactions": "reactions",
    "net_comments": "comments",
    "shares": "shares",
    "net_saves": "saves",
    "link_clicks": "link_clicks",
    "video_play_time": "watch_ms",
    "video_average_play_time": "average_watch_ms",
    "video_three_second_views": "three_second_views",
    "instream_ads_estimated_earnings": "earnings",
}


def _cell_value(cell: Any) -> Any:
    renderer = (cell or {}).get("renderer") if isinstance(cell, dict) else None
    if not isinstance(renderer, dict):
        return None
    if "Error" in str(renderer.get("__typename")):
        return None
    result = renderer.get("result")
    if isinstance(result, dict):
        return result.get("value")
    return renderer.get("value_for_sort")


def posts_from(bodies: list[Any]) -> list[dict[str, Any]]:
    """Every post row the Content grid loaded, with its metrics."""
    posts: dict[str, dict[str, Any]] = {}

    def visit(node: dict[str, Any]) -> None:
        if node.get("__typename") != "BizWebUnifiedTableRow" or not node.get("row_id"):
            return
        info = ((node.get("header") or {}).get("entity") or {}).get("entity_info") or {}
        content = info.get("tofu_business_content_info") or {}
        actions = content.get("post_actions") or {}
        video = info.get("video") or {}
        fields = node.get("fields") or {}
        date = ((fields.get("date") or {}).get("renderer")) or {}
        post_id = str(node["row_id"])
        metrics = {name: _cell_value(fields.get(key)) for key, name in METRIC_NAMES.items() if key in fields}
        posts[post_id] = {
            "post_id": post_id,
            "description": info.get("title"),
            "type": info.get("post_type"),
            "created_at": info.get("created_at") or date.get("date_time"),
            "scheduled": bool(date.get("is_scheduled")),
            "scheduled_at": date.get("date_time") if date.get("is_scheduled") else None,
            "stage": str(content.get("unpublished_content_publishing_stage") or "").lower() or None,
            "video_id": video.get("id"),
            "video_state": str(video.get("publishing_state_enum") or "").lower() or None,
            "alerts": video.get("publishing_alerts") or [],
            "duration_seconds": info.get("video_duration_in_sec"),
            "can_delete": actions.get("can_delete"),
            "can_edit": actions.get("can_edit"),
            "url": f"https://www.facebook.com/reel/{video['id']}" if video.get("id") else f"https://www.facebook.com/{post_id}",
            "metrics": metrics,
        }

    def visit_pending(node: dict[str, Any]) -> None:
        # Scheduled posts and drafts: `entity_list` rows, an entity and its info.
        kind = str(node.get("entity_type") or "")
        info = node.get("entity_info")
        if not node.get("entity_id") or not isinstance(info, dict) or kind not in PENDING:
            return
        content = info.get("tofu_business_content_info") or {}
        actions = content.get("post_actions") or {}
        pending = (info.get("business_pending_publish_content") or [{}])[0] or {}
        video = info.get("video") or {}
        post_id = str(node["entity_id"])
        caption = info.get("title") or ((pending.get("content_message") or {}).get("text")) or ""
        posts.setdefault(
            post_id,
            {
                "post_id": post_id,
                "description": caption,
                "title": ((video.get("savable_title") or {}).get("text")),
                "type": info.get("post_type"),
                "created_at": pending.get("creation_time") or info.get("created_at"),
                "scheduled": kind == "SCHEDULED_POST",
                "scheduled_at": pending.get("publish_time"),
                "stage": str(content.get("unpublished_content_publishing_stage") or "").lower() or PENDING[kind],
                "video_id": video.get("id"),
                "video_state": str(video.get("publishing_state_enum") or "").lower() or None,
                "alerts": video.get("publishing_alerts") or [],
                "duration_seconds": None,
                "can_delete": actions.get("can_delete"),
                "can_edit": actions.get("can_edit"),
                "url": None,
                "metrics": {},
            },
        )

    for body in bodies:
        for document in documents(body):
            _walk(document, visit)
            _walk(document, visit_pending)
    return list(posts.values())


PENDING = {"SCHEDULED_POST": "scheduled", "DRAFT_POST": "draft", "DRAFT": "draft", "UNPUBLISHED_POST": "draft"}
