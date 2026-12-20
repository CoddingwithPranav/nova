import copy
import json
from pathlib import Path
from typing import Any

from .services import SERVICES, Service

# `create_app` replaces FastAPI's generator with this merged document, so a
# route the gateway serves itself has to be merged here or it never reaches
# /docs or the exported openapi.json. The providers' OpenAI-compatible routes
# (`/<provider>/v1/chat/completions`, `/<provider>/v1/conversations`) are that
# set. They are merged *after* the wrappers, because for the paths they share
# (ChatGPT's chat completions) the gateway's route is the one that
# answers.


def _openai_spec() -> dict[str, Any]:
    from fastapi import FastAPI

    from .admin import router as admin_router
    from .openai import router

    holder = FastAPI(title="OpenAI-compatible")
    holder.include_router(router)
    # The operator surface is documented alongside: the lab's contract test
    # reads this file, and `/admin` is a route the lab now calls.
    holder.include_router(admin_router)
    spec = copy.deepcopy(holder.openapi())
    components = spec.get("components") or {}
    replacements = {
        f"#/components/{section}/{name}": f"#/components/{section}/openai_{name}"
        for section, definitions in components.items()
        if isinstance(definitions, dict)
        for name in definitions
    }
    spec = _rewrite_refs(spec, replacements)
    spec["components"] = {
        section: {f"openai_{name}": definition for name, definition in definitions.items()}
        for section, definitions in (spec.get("components") or {}).items()
        if isinstance(definitions, dict)
    }
    return spec


def _rewrite_refs(value: Any, replacements: dict[str, str]) -> Any:
    if isinstance(value, dict):
        return {
            key: _rewrite_refs(item, replacements) for key, item in value.items()
        }
    if isinstance(value, list):
        return [_rewrite_refs(item, replacements) for item in value]
    if isinstance(value, str):
        return replacements.get(value, value)
    return value


def _namespace_spec(service: Service) -> dict[str, Any]:
    spec = copy.deepcopy(service.app.openapi())
    components = spec.get("components") or {}
    replacements: dict[str, str] = {}

    for section, definitions in components.items():
        if not isinstance(definitions, dict):
            continue
        for name in definitions:
            replacements[f"#/components/{section}/{name}"] = (
                f"#/components/{section}/{service.slug}_{name}"
            )

    spec = _rewrite_refs(spec, replacements)
    namespaced_components: dict[str, dict[str, Any]] = {}
    for section, definitions in (spec.get("components") or {}).items():
        if isinstance(definitions, dict):
            namespaced_components[section] = {
                f"{service.slug}_{name}": definition
                for name, definition in definitions.items()
            }
    spec["components"] = namespaced_components

    for path_item in (spec.get("paths") or {}).values():
        if not isinstance(path_item, dict):
            continue
        for operation in path_item.values():
            if not isinstance(operation, dict):
                continue
            operation["tags"] = [service.display_name]
            operation_id = operation.get("operationId")
            if operation_id:
                operation["operationId"] = f"{service.slug}_{operation_id}"
    return spec


def build_openapi() -> dict[str, Any]:
    merged: dict[str, Any] = {
        "openapi": "3.1.0",
        "info": {
            "title": "Home Lab gateway",
            "version": "0.1.0",
            "description": (
                "One OpenAPI document for Antigravity, Gemini, ChatGPT, Qwen, "
                "Flow, YouTube Studio and Meta Business Suite."
            ),
        },
        "paths": {},
        "components": {},
        "tags": [
            {
                "name": service.display_name,
                "description": f"{service.display_name} wrapper",
            }
            for service in SERVICES
        ],
    }
    for service in SERVICES:
        spec = _namespace_spec(service)
        for path, path_item in (spec.get("paths") or {}).items():
            merged["paths"][f"/{service.slug}{path}"] = path_item
        for section, definitions in (spec.get("components") or {}).items():
            merged["components"].setdefault(section, {}).update(definitions)

    openai_spec = _openai_spec()
    for path, path_item in (openai_spec.get("paths") or {}).items():
        merged["paths"].setdefault(path, {}).update(path_item)
    for section, definitions in (openai_spec.get("components") or {}).items():
        merged["components"].setdefault(section, {}).update(definitions)

    return merged


def write_openapi(path: Path) -> None:
    path.write_text(
        json.dumps(build_openapi(), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
