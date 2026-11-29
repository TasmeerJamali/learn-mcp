/**
 * A deliberately badly designed version of create_note, kept only to compare
 * with the real one in src/index.ts (see tool-design-comparison.md).
 * It is NOT registered on the live server. Don't copy it.
 *
 * What's wrong with it:
 * - a vague name ("save") that could mean saving anything;
 * - no title and no description, so the model has to guess when to call it;
 * - a loose schema: one free-form "data" field that accepts anything at all;
 * - no annotations, so the host can't tell it changes data;
 * - an unstructured reply the model has to parse.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export const badSaveInput = z.object({ data: z.any() });

export function registerBadSaveTool(server: McpServer): void {
  server.registerTool("save", { inputSchema: badSaveInput }, async ({ data }) => ({
    content: [{ type: "text", text: `ok ${JSON.stringify(data)}` }],
  }));
}
