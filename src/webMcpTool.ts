import {
  ACTION_TEXT_LIMIT,
  MASKED_VALUE,
  describeAction,
  isSensitiveField,
} from "./questions.ts";
import type { ProposedAction } from "./types.ts";

// A tool the page registered through WebMCP. The caller supplies the definition;
// the gate does not discover tools.
export type WebMcpTool = {
  name: string;
  description: string;
  inputSchema?: unknown;
  execute: (args: unknown) => Promise<unknown> | unknown;
};

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// Mask WebMCP tool arguments with the same test fill() uses. An argument has no
// DOM element, so its key stands in for the field name, and its JSON Schema
// property (when the tool declares one) for the label and input type. Expects
// plain JSON data. Schema composition ($ref, anyOf, ...) is not followed.
function maskArguments(
  value: unknown,
  schema?: unknown,
): { value: unknown; masked: boolean } {
  let masked = false;
  const walk = (node: unknown, nodeSchema: unknown): unknown => {
    if (Array.isArray(node)) {
      const items = asObject(nodeSchema)?.items;
      return node.map((item) => walk(item, items));
    }
    const object = asObject(node);
    if (!object) return node;
    const properties = asObject(asObject(nodeSchema)?.properties);
    // fromEntries defines own properties, so a "__proto__" key stays visible.
    return Object.fromEntries(
      Object.entries(object).map(([key, child]) => {
        const property = asObject(properties?.[key]);
        const sensitive = isSensitiveField({
          name: key,
          label: [property?.title, property?.description]
            .filter((s) => typeof s === "string")
            .join(" "),
          inputType: property?.format === "password" ? "password" : undefined,
        });
        if (!sensitive) return [key, walk(child, property)];
        masked = true;
        return [key, MASKED_VALUE];
      }),
    );
  };
  return { value: walk(value, schema), masked };
}

// Turn a tool call into the action the gate judges and the closure it may run.
export function prepareToolCall(
  tool: WebMcpTool,
  args: unknown,
): { action: ProposedAction; forceAsk?: string; run: () => Promise<unknown> | unknown } {
  // Copy the arguments and hold on to the handler now, before the gate awaits
  // anything, so what runs is what was classified and approved. WebMCP
  // arguments are JSON; a value JSON cannot encode throws here, before any side
  // effect.
  const { name, description, inputSchema, execute } = tool;
  const json = JSON.stringify(args) as string | undefined;
  const input: unknown = json === undefined ? undefined : JSON.parse(json);
  // As in Gate.fill(), sensitive values never enter the ProposedAction.
  const shown = maskArguments(input, inputSchema);
  const action: ProposedAction = {
    kind: "tool",
    target: `WebMCP tool ${JSON.stringify(name)}`,
    value: JSON.stringify(shown.value),
    tool: { description, maskedArguments: shown.masked },
  };
  // The classifier only gets the start of a long action, so it cannot be the
  // one to allow a call whose tail it never saw.
  const forceAsk =
    describeAction(action).length > ACTION_TEXT_LIMIT
      ? "tool call is too long for the classifier to see in full"
      : undefined;
  return { action, forceAsk, run: () => execute.call(tool, input) };
}
