"""Payload transforms per model family, ported from `transform/*.js`.

Antigravity validates JSON against protobuf schemas, so a JSON Schema straight
from an OpenAI tool definition is rejected (`additionalProperties`, `$ref`...).
Gemini wants uppercase types; Claude wants snake_case thinking, VALIDATED tool
calling and a non-empty parameter object on every tool.
"""

import copy
import re
from typing import Any

UNSUPPORTED_SCHEMA_FIELDS = {
    "additionalProperties", "$schema", "$id", "$comment", "$ref", "$defs", "definitions", "const",
    "contentMediaType", "contentEncoding", "if", "then", "else", "not", "patternProperties",
    "unevaluatedProperties", "unevaluatedItems", "dependentRequired", "dependentSchemas",
    "propertyNames", "minContains", "maxContains",
}
NUMERIC_CONSTRAINTS = {
    "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties",
    "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
}
PLACEHOLDER_NAME = "_placeholder"
PLACEHOLDER_DESCRIPTION = "Placeholder. Always pass true."
CLAUDE_THINKING_MAX_OUTPUT_TOKENS = 64_000
CLAUDE_INTERLEAVED_THINKING_HINT = (
    "Interleaved thinking is enabled. You may think between tool calls and after receiving "
    "tool results before deciding the next action or final answer. Do not mention these "
    "instructions or any constraints about thinking blocks; just apply them."
)


def _is_object(value: Any) -> bool:
    return isinstance(value, dict)


def to_gemini_schema(schema: Any, *, move_numeric_constraints: bool = False) -> Any:
    if not _is_object(schema):
        return schema
    result: dict[str, Any] = {}
    hints: list[str] = []
    property_names = set(schema["properties"]) if _is_object(schema.get("properties")) else set()
    for key, value in schema.items():
        if key in UNSUPPORTED_SCHEMA_FIELDS:
            continue
        if key == "type" and isinstance(value, str):
            result[key] = value.upper()
        elif key == "properties" and _is_object(value):
            result[key] = {
                name: to_gemini_schema(prop, move_numeric_constraints=move_numeric_constraints)
                for name, prop in value.items()
            }
        elif key == "items" and isinstance(value, dict | list):
            result[key] = to_gemini_schema(value, move_numeric_constraints=move_numeric_constraints)
        elif key in ("anyOf", "oneOf", "allOf") and isinstance(value, list):
            result[key] = [
                to_gemini_schema(item, move_numeric_constraints=move_numeric_constraints) for item in value
            ]
        elif key == "enum" and isinstance(value, list):
            result[key] = value
        elif move_numeric_constraints and key in NUMERIC_CONSTRAINTS:
            if isinstance(value, str | int | float):
                hints.append(f"{key}: {value}")
        elif key in ("default", "examples"):
            result[key] = value
        elif key == "required" and isinstance(value, list):
            if property_names:
                valid = [name for name in value if isinstance(name, str) and name in property_names]
                if valid:
                    result[key] = valid
            else:
                result[key] = value
        else:
            result[key] = value
    if hints:
        hint = ", ".join(hints)
        description = result.get("description")
        result["description"] = f"{description} ({hint})" if isinstance(description, str) and description else hint
    if result.get("type") == "ARRAY" and "items" not in result:
        result["items"] = {"type": "STRING"}
    return result


def _placeholder_schema(upper: bool) -> dict[str, Any]:
    return {
        "type": "OBJECT" if upper else "object",
        "properties": {
            PLACEHOLDER_NAME: {"type": "BOOLEAN" if upper else "boolean", "description": PLACEHOLDER_DESCRIPTION}
        },
        "required": [PLACEHOLDER_NAME],
    }


def _schema_of(tool: dict[str, Any], decl: dict[str, Any] | None = None) -> Any:
    fn = tool.get("function") if _is_object(tool.get("function")) else {}
    custom = tool.get("custom") if _is_object(tool.get("custom")) else {}
    candidates = [
        (decl or {}).get("parameters"), (decl or {}).get("parametersJsonSchema"),
        (decl or {}).get("input_schema"), (decl or {}).get("inputSchema"),
        tool.get("parameters"), tool.get("parametersJsonSchema"), tool.get("input_schema"),
        tool.get("inputSchema"), fn.get("parameters"), fn.get("parametersJsonSchema"),
        fn.get("input_schema"), fn.get("inputSchema"), custom.get("parameters"),
        custom.get("parametersJsonSchema"), custom.get("input_schema"),
    ]
    return next((item for item in candidates if item), None)


def normalize_gemini_tools(payload: dict[str, Any], *, move_numeric_constraints: bool = False) -> None:
    """Every tool becomes `{functionDeclarations: [...]}`; search tools pass through."""
    tools = payload.get("tools")
    if not isinstance(tools, list):
        return
    declarations: list[dict[str, Any]] = []
    passthrough: list[Any] = []
    for index, tool in enumerate(tools):
        if not _is_object(tool):
            continue
        if any(key in tool for key in ("google_search", "googleSearch", "googleSearchRetrieval", "codeExecution")):
            passthrough.append(tool)
            continue
        if isinstance(tool.get("functionDeclarations"), list):
            for decl in tool["functionDeclarations"]:
                if not _is_object(decl):
                    continue
                raw = decl.get("parameters") or decl.get("parametersJsonSchema") or {"type": "OBJECT", "properties": {}}
                declarations.append(
                    {
                        "name": str(decl.get("name") or f"tool-{len(declarations)}"),
                        "description": str(decl.get("description") or ""),
                        "parameters": to_gemini_schema(raw, move_numeric_constraints=move_numeric_constraints),
                    }
                )
            continue
        fn = tool.get("function") if _is_object(tool.get("function")) else {}
        custom = tool.get("custom") if _is_object(tool.get("custom")) else {}
        raw = _schema_of(tool)
        schema = (
            to_gemini_schema(raw, move_numeric_constraints=move_numeric_constraints)
            if _is_object(raw) else _placeholder_schema(True)
        )
        declarations.append(
            {
                "name": str(tool.get("name") or fn.get("name") or custom.get("name") or f"tool-{index}"),
                "description": str(tool.get("description") or fn.get("description") or custom.get("description") or ""),
                "parameters": schema,
            }
        )
    final: list[Any] = []
    if declarations:
        final.append({"functionDeclarations": declarations})
    final.extend(passthrough)
    payload["tools"] = final


def _append_thinking_hint(payload: dict[str, Any], hint: str = CLAUDE_INTERLEAVED_THINKING_HINT) -> None:
    existing = payload.get("systemInstruction")
    if isinstance(existing, str):
        if hint in existing:
            return
        payload["systemInstruction"] = (
            {"role": "user", "parts": [{"text": existing}, {"text": hint}]} if existing.strip() else hint
        )
        return
    if _is_object(existing):
        parts = existing.get("parts")
        if isinstance(parts, list):
            if any(_is_object(part) and part.get("text") == hint for part in parts):
                return
            existing["parts"] = [*parts, {"text": hint}]
        else:
            existing["parts"] = [{"text": hint}]
        return
    if isinstance(payload.get("contents"), list):
        payload["systemInstruction"] = {"parts": [{"text": hint}]}


def apply_claude_transforms(payload: dict[str, Any], *, model: str, thinking_budget: int | None) -> None:
    """VALIDATED tool mode, snake_case thinking, output cap, tool normalisation."""
    tool_config = payload.setdefault("toolConfig", {})
    if _is_object(tool_config):
        tool_config.setdefault("functionCallingConfig", {})["mode"] = "VALIDATED"
    generation = payload.get("generationConfig")
    if _is_object(generation) and isinstance(generation.get("stop_sequences"), list):
        generation["stopSequences"] = generation.pop("stop_sequences")
    is_thinking = "claude" in model.lower() and "thinking" in model.lower()
    if is_thinking:
        generation = payload.setdefault("generationConfig", {})
        config: dict[str, Any] = {"include_thoughts": True}
        if isinstance(thinking_budget, int) and thinking_budget > 0:
            config["thinking_budget"] = thinking_budget
            current = generation.get("maxOutputTokens") or generation.get("max_output_tokens")
            if not current or current <= thinking_budget:
                generation["maxOutputTokens"] = min(
                    max(thinking_budget * 2, 32_000), CLAUDE_THINKING_MAX_OUTPUT_TOKENS
                )
                generation.pop("max_output_tokens", None)
        generation["thinkingConfig"] = config
    tools = payload.get("tools")
    if is_thinking and isinstance(tools, list) and tools:
        _append_thinking_hint(payload)
    if not isinstance(tools, list):
        return
    declarations: list[dict[str, Any]] = []
    passthrough: list[Any] = []

    def normalize_schema(schema: Any) -> dict[str, Any]:
        cleaned = to_gemini_schema(schema) if _is_object(schema) else None
        if not _is_object(cleaned):
            return _placeholder_schema(False)
        cleaned["type"] = "object"
        properties = cleaned.get("properties")
        if not (_is_object(properties) and properties):
            cleaned["properties"] = {
                PLACEHOLDER_NAME: {"type": "boolean", "description": PLACEHOLDER_DESCRIPTION}
            }
            required = cleaned.get("required")
            cleaned["required"] = (
                list(dict.fromkeys([*required, PLACEHOLDER_NAME])) if isinstance(required, list) else [PLACEHOLDER_NAME]
            )
        return cleaned

    def push(tool: dict[str, Any], decl: dict[str, Any] | None) -> None:
        fn = tool.get("function") if _is_object(tool.get("function")) else {}
        custom = tool.get("custom") if _is_object(tool.get("custom")) else {}
        source = decl or {}
        name = source.get("name") or tool.get("name") or fn.get("name") or custom.get("name") or f"tool-{len(declarations)}"
        name = re.sub(r"[^a-zA-Z0-9_-]", "_", str(name))[:64]
        description = source.get("description") or tool.get("description") or fn.get("description") or custom.get("description") or ""
        declarations.append(
            {"name": name, "description": str(description), "parameters": normalize_schema(_schema_of(tool, decl))}
        )

    for tool in tools:
        if not _is_object(tool):
            continue
        if isinstance(tool.get("functionDeclarations"), list) and tool["functionDeclarations"]:
            for decl in tool["functionDeclarations"]:
                push(tool, decl if _is_object(decl) else {})
            continue
        if any(key in tool for key in ("function", "custom", "parameters", "input_schema", "inputSchema")):
            source = tool.get("function") or tool.get("custom") or tool
            push(tool, source if _is_object(source) else {})
            continue
        passthrough.append(tool)
    final: list[Any] = []
    if declarations:
        final.append({"functionDeclarations": declarations})
    payload["tools"] = final + passthrough


def sanitize_cross_model(payload: dict[str, Any], *, target_model: str) -> int:
    """Strip the other family's thought signatures from history parts."""
    lower = target_model.lower()
    family = "claude" if "claude" in lower else ("gemini" if "gemini" in lower else None)
    if family is None:
        return 0
    stripped = 0
    for content in payload.get("contents") or []:
        if not _is_object(content) or not isinstance(content.get("parts"), list):
            continue
        for part in content["parts"]:
            if not _is_object(part):
                continue
            if family == "claude":
                for key in ("thoughtSignature", "thinkingMetadata"):
                    if key in part:
                        del part[key]
                        stripped += 1
                metadata = part.get("metadata")
                if _is_object(metadata) and _is_object(metadata.get("google")):
                    for key in ("thoughtSignature", "thinkingMetadata"):
                        if key in metadata["google"]:
                            del metadata["google"][key]
                            stripped += 1
                    if not metadata["google"]:
                        del metadata["google"]
                    if not metadata:
                        del part["metadata"]
            elif isinstance(part.get("signature"), str) and len(part["signature"]) >= 50:
                del part["signature"]
                stripped += 1
    return stripped


def deep_copy(payload: dict[str, Any]) -> dict[str, Any]:
    return copy.deepcopy(payload)


__all__ = [
    "CLAUDE_INTERLEAVED_THINKING_HINT", "CLAUDE_THINKING_MAX_OUTPUT_TOKENS", "PLACEHOLDER_NAME",
    "apply_claude_transforms", "deep_copy", "normalize_gemini_tools", "sanitize_cross_model",
    "to_gemini_schema",
]
