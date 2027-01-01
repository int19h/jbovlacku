import { placeGlyph } from "../../core/src/place-glyphs.ts";

export function plainDefinitionText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((paragraph) => {
      if (!Array.isArray(paragraph)) return "";
      return paragraph
        .map((node) => {
          if (typeof node === "string") return node;
          if (typeof node === "number" && Number.isInteger(node) && node > 0)
            return node <= 50 ? placeGlyph(node) : `[place ${node}]`;
          if (node && typeof node === "object" && !Array.isArray(node)) {
            if (typeof node.label === "string") return node.label;
            if (typeof node.code === "string") return node.code;
            if (typeof node.operand === "string")
              return `[operand ${node.operand}]`;
          }
          return "";
        })
        .join("");
    })
    .join("\n");
}
