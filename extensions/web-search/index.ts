/**
 * Web Search Extension
 *
 * Adds a `web_search` tool that searches the web using the Z.ai Web Search API.
 * Returns structured results with titles, summaries, and URLs.
 *
 * Uses the Z.ai API key stored in Pi's auth (the "zai" provider key from /login).
 * No additional environment variables needed.
 *
 * Install: copy or symlink into ~/.pi/agent/extensions/ or .pi/extensions/
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";

interface SearchResult {
  title: string;
  content: string;
  link: string;
  media: string;
  icon: string;
  refer: string;
  publish_date: string;
}

interface SearchResponse {
  id: string;
  created: number;
  search_result: SearchResult[];
}

export default function webSearchExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web using the Z.ai search engine. Returns a list of results with titles, " +
      "summaries, URLs, and metadata. Use this to find documentation, look up current information, " +
      "research topics, or find answers to questions that require up-to-date web data.",
    promptSnippet: "Search the web for current information",
    promptGuidelines: [
      "Use web_search when you need to find information on the web, look up documentation, or research a topic.",
      "web_search returns summaries and links — use web_fetch on a result link if you need the full page content.",
      "Prefer web_search over guessing when the user asks about something you may not have up-to-date knowledge about.",
    ],
    parameters: Type.Object({
      query: Type.String({
        description: "The search query",
      }),
      count: Type.Optional(
        Type.Number({
          description: "Number of results to return (1-50, default 10)",
          minimum: 1,
          maximum: 50,
        }),
      ),
      recency_filter: Type.Optional(
        StringEnum(
          ["oneDay", "oneWeek", "oneMonth", "oneYear", "noLimit"] as const,
          {
            description:
              "Restrict results to a time range: oneDay, oneWeek, oneMonth, oneYear, or noLimit (default)",
          },
        ),
      ),
      domain_filter: Type.Optional(
        Type.String({
          description:
            "Restrict results to a specific domain (e.g. 'docs.python.org')",
        }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider("zai");
      if (!apiKey) {
        throw new Error(
          "No Z.ai API key found. Run `pi /login` with the zai provider to add one.",
        );
      }

      onUpdate?.({
        content: [{ type: "text" as const, text: `Searching for "${params.query}"...` }],
      });

      const body: Record<string, unknown> = {
        search_engine: "search-prime",
        search_query: params.query,
      };

      if (params.count) body.count = params.count;
      if (params.recency_filter) body.search_recency_filter = params.recency_filter;
      if (params.domain_filter) body.search_domain_filter = params.domain_filter;

      try {
        const response = await fetch("https://api.z.ai/api/paas/v4/web_search", {
          method: "POST",
          signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(
            `Z.ai API error: HTTP ${response.status} ${response.statusText} — ${errorText}`,
          );
        }

        const data = (await response.json()) as SearchResponse;

        if (!data.search_result || data.search_result.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No results found for "${params.query}".`,
              },
            ],
            details: { query: params.query, resultCount: 0 },
          };
        }

        // Format results for the LLM
        const formatted = data.search_result
          .map((result, i) => {
            const parts: string[] = [];
            parts.push(`## ${i + 1}. ${result.title}`);
            if (result.link) parts.push(`URL: ${result.link}`);
            if (result.media) parts.push(`Source: ${result.media}`);
            if (result.publish_date) parts.push(`Published: ${result.publish_date}`);
            if (result.content) parts.push(`\n${result.content}`);
            return parts.join("\n");
          })
          .join("\n\n---\n\n");

        return {
          content: [
            {
              type: "text" as const,
              text: `Search results for "${params.query}" (${data.search_result.length} results):\n\n${formatted}`,
            },
          ],
          details: {
            query: params.query,
            resultCount: data.search_result.length,
            results: data.search_result,
          },
        };
      } catch (err: any) {
        if (err.name === "AbortError") {
          return {
            content: [
              {
                type: "text" as const,
                text: `Search for "${params.query}" was cancelled.`,
              },
            ],
            isError: true,
            details: { query: params.query, error: "aborted" },
          };
        }

        throw err;
      }
    },
  });
}
