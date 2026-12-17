import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { assertActive, AxbusError, safeDiagnostic } from '../errors.js';
import { closestName, toolError, type Issue } from './feedback.js';

type ExecuteScoped = <T>(signal: AbortSignal, operation: () => Promise<T>) => Promise<T>;
const invalid = { stage: 'validate', outcome: 'none', next: 'fix_input' } as const;

export class ToolServer {
  readonly protocol = new Server({ name: 'axbus', version: '0.1.0' }, { capabilities: { tools: {} } });
  private readonly tools = new Map<string, { descriptor: Tool; call(input: unknown, signal: AbortSignal): Promise<CallToolResult> }>();
  private pending: Promise<unknown> = Promise.resolve();
  private readonly shutdown = new AbortController();

  constructor(private readonly executeScoped: ExecuteScoped) {
    this.protocol.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...this.tools.values()].map(({ descriptor }) => descriptor) }));
    this.protocol.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) => {
      const tool = this.tools.get(params.name);
      if (tool) return tool.call(params.arguments ?? {}, signal);
      const suggestion = closestName(params.name, [...this.tools.keys()]);
      return toolError('UNKNOWN_TOOL', `Unknown tool: ${params.name}`, suggestion
        ? `Did you mean ${suggestion}? Use tools/list to verify the exact name.`
        : 'Call tools/list and use one of the registered names exactly.', { ...invalid, next: 'discover' });
    });
  }

  register<T>(name: string, description: string, schema: z.ZodType<T>, operation: (input: T) => Promise<Record<string, unknown>>) {
    const json = z.toJSONSchema(schema, { io: 'input' });
    const properties = Object.fromEntries(Object.entries(json.properties ?? {}).map(([field, value]) => [
      field, typeof value === 'object' ? value : value ? {} : { not: {} },
    ]));
    const inputSchema: Tool['inputSchema'] = {
      type: 'object', properties, required: json.required, additionalProperties: false,
    };
    const names = Object.keys(properties);
    const required = json.required ?? [];
    const parameters = { required, optional: names.filter((name) => !required.includes(name)) };
    this.tools.set(name, {
      descriptor: { name, description, inputSchema },
      call: async (input, signal) => {
        const parsed = schema.safeParse(input);
        if (!parsed.success) {
          const issues = parsed.error.issues.flatMap<Issue>((issue) => {
            if (issue.code === 'unrecognized_keys') return issue.keys.map((name) => {
              const suggestion = closestName(name, names);
              return { field: safeDiagnostic(name, 80), message: 'Unknown argument.', suggestion,
                hint: suggestion ? `Use ${suggestion} instead.` : 'Remove this field or replace it with a documented argument.' };
            });
            const field = issue.path.map(String).join('.') || '$';
            const fieldSchema = json.properties?.[field];
            const detail = fieldSchema && typeof fieldSchema === 'object' ? fieldSchema.description : undefined;
            return [{ field, message: safeDiagnostic(issue.message, 400), hint: detail ?? safeDiagnostic(issue.message, 400) }];
          });
          return toolError('INVALID_ARGUMENTS', `Invalid arguments for ${name}.`, 'Correct the listed fields and call the same tool again. Do not send extra arguments or stringify numbers and booleans.',
            invalid, { issues: issues.slice(0, 20), parameters });
        }
        const requestSignal = AbortSignal.any([signal, this.shutdown.signal]);
        const result = this.pending.then(() => {
          assertActive(requestSignal, 'queue');
          return this.executeScoped(requestSignal, () => operation(parsed.data));
        });
        this.pending = result.catch(() => undefined);
        try {
          const structuredContent = { ok: true, ...await result };
          return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
        } catch (error) {
          if (error instanceof AxbusError) return toolError(error.code, error.message, error.hint, error.recovery);
          return toolError('OPERATION_FAILED', error instanceof Error ? error.message : String(error),
            `${description} If this call writes, verify the observed state before retrying.`,
            { stage: 'prepare', outcome: 'unknown', next: 'verify' });
        }
      },
    });
  }

  async close() {
    this.shutdown.abort();
    await this.pending;
    await this.protocol.close();
  }
}
