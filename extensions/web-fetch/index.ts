/**
 * Web Fetch Extension
 *
 * Adds a `web_fetch` tool that retrieves the content of a web page.
 * Returns the page text (with HTML stripped) for use by the LLM.
 *
 * Install: copy or symlink into ~/.pi/agent/extensions/ or .pi/extensions/
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function webFetchExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Fetch the content of a web page by URL. Returns the page text with HTML stripped. " +
      "Useful for reading documentation, blog posts, API references, and other web resources. " +
      "For very long pages, the content is truncated to a reasonable size.",
    promptSnippet: "Fetch and read web page content from a URL",
    promptGuidelines: [
      "Use web_fetch when you need to look up documentation or read a web page the user mentions.",
      "web_fetch returns plain text with HTML stripped, so it is best for article/documentation pages, not interactive web apps.",
    ],
    parameters: Type.Object({
      url: Type.String({
        description: "The full URL of the page to fetch (e.g. https://example.com/docs)",
      }),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const { url } = params;

      // Validate URL
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return {
          content: [
            {
              type: "text" as const,
              text: `Invalid URL: ${url}`,
            },
          ],
          isError: true,
          details: { url, error: "invalid_url" },
        };
      }

      if (!["http:", "https:"].includes(parsed.protocol)) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Unsupported protocol: ${parsed.protocol}. Only http and https are allowed.`,
            },
          ],
          isError: true,
          details: { url, error: "unsupported_protocol" },
        };
      }

      onUpdate?.({
        content: [{ type: "text" as const, text: `Fetching ${url}...` }],
      });

      try {
        const response = await fetch(url, {
          signal,
          redirect: "follow",
          headers: {
            "User-Agent":
              "Mozilla/5.0 (compatible; PiAgent/1.0; +https://github.com/earendil-works/pi)",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7",
          },
        });

        if (!response.ok) {
          return {
            content: [
              {
                type: "text" as const,
                text: `HTTP ${response.status} ${response.statusText} for ${url}`,
              },
            ],
            isError: true,
            details: { url, status: response.status, statusText: response.statusText },
          };
        }

        const contentType = response.headers.get("content-type") ?? "";
        const body = await response.text();

        // Extract text content based on content type
        let text: string;

        if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
          text = htmlToText(body);
        } else if (
          contentType.includes("text/plain") ||
          contentType.includes("application/json") ||
          contentType.includes("application/xml") ||
          contentType.includes("text/markdown")
        ) {
          text = body;
        } else {
          // For binary/unknown types, just note the content type and size
          return {
            content: [
              {
                type: "text" as const,
                text: `Fetched ${url} — content type: ${contentType}, size: ${body.length} bytes. ` +
                  `This does not appear to be a text-based page.`,
              },
            ],
            details: { url, contentType, size: body.length },
          };
        }

        // Truncate if very long (keep under ~50KB of text)
        const MAX_LENGTH = 50_000;
        const truncated = text.length > MAX_LENGTH;
        if (truncated) {
          text = text.slice(0, MAX_LENGTH) + "\n\n[... content truncated ...]";
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Content from ${url}:\n\n${text}`,
            },
          ],
          details: {
            url,
            contentType,
            originalSize: body.length,
            textLength: text.length,
            truncated,
          },
        };
      } catch (err: any) {
        if (err.name === "AbortError") {
          return {
            content: [
              {
                type: "text" as const,
                text: `Fetch of ${url} was cancelled.`,
              },
            ],
            isError: true,
            details: { url, error: "aborted" },
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Failed to fetch ${url}: ${err.message}`,
            },
          ],
          isError: true,
          details: { url, error: err.message },
        };
      }
    },
  });
}

/**
 * Minimal HTML-to-text converter.
 * Strips tags, decodes entities, and normalises whitespace.
 * Handles `<script>`, `<style>`, `<head>` removal and preserves
 * block-level structure with newlines.
 */
function htmlToText(html: string): string {
  let text = html;

  // Remove head, script, style, noscript blocks entirely
  text = text.replace(/<head[\s>][\s\S]*?<\/head>/gi, "");
  text = text.replace(/<script[\s>][\s\S]*?<\/script>/gi, "");
  text = text.replace(/<style[\s>][\s\S]*?<\/style>/gi, "");
  text = text.replace(/<noscript[\s>][\s\S]*?<\/noscript>/gi, "");
  text = text.replace(/<svg[\s>][\s\S]*?<\/svg>/gi, "");

  // Convert block-level elements to newlines
  text = text.replace(/<\/?(p|div|br|h[1-6]|li|tr|dt|dd|blockquote|pre|hr|section|article|main|header|footer|nav|aside|figure|figcaption|details|summary)[^>]*>/gi, "\n");

  // Add spacing around list items and table cells
  text = text.replace(/<\/(td|th)>/gi, " ");

  // Remove all remaining HTML tags
  text = text.replace(/<[^>]+>/g, "");

  // Decode common HTML entities
  text = text.replace(/&amp;/g, "&");
  text = text.replace(/&lt;/g, "<");
  text = text.replace(/&gt;/g, ">");
  text = text.replace(/&quot;/g, '"');
  text = text.replace(/&#39;/g, "'");
  text = text.replace(/&nbsp;/g, " ");
  text = text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
  text = text.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

  // Normalise whitespace: collapse runs of blank lines
  text = text.replace(/[ \t]+/g, " ");
  text = text.replace(/\n[ \t]+/g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");

  return text.trim();
}
