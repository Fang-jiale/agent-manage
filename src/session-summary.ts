// Keep the directory preview bounded independently of the full message body.
// Both old history migrations and new writes use exactly the same formatting.
export function storedPreview(role: string, content: string): string {
  try {
    const value = JSON.parse(content) as {
      text?: string;
      chunks?: { type?: string; text?: string; content?: unknown }[];
      attachments?: { name?: string }[];
    };
    let text = "";
    if (role === "user") {
      text = typeof value.text === "string" ? value.text : "";
      if (!text && value.attachments?.length) text = "[附件] " + (value.attachments[0].name || "");
    } else {
      text = (value.chunks || []).filter((chunk) => chunk.type === "text").map((chunk) => {
        if (typeof chunk.text === "string" && chunk.text) return chunk.text;
        if (typeof chunk.content === "string") return chunk.content;
        if (Array.isArray(chunk.content)) return chunk.content.map((item: unknown) => {
          if (!item || typeof item !== "object") return "";
          const part = item as { type?: string; text?: string };
          return part.type === "text" && typeof part.text === "string" ? part.text : "";
        }).join("");
        return "";
      }).join("");
      if (!text && value.chunks?.length) text = "[" + (value.chunks[value.chunks.length - 1].type || "chunk") + "]";
    }
    text = text.replace(/[#>*`\-]/g, " ").replace(/\s+/g, " ").trim();
    // Code points avoid splitting surrogate pairs before MySQL utf8mb4 encoding.
    const characters = Array.from(text.slice(0, 162));
    return characters.length > 80 ? characters.slice(0, 80).join("") + "…" : text;
  } catch {
    return "";
  }
}
