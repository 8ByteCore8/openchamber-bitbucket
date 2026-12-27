// OpenCode plugin entry. OpenChamber lists the built plugin/index.js in the
// OpenCode config it owns and hands the options from Settings → Extensions →
// Bitbucket over as ctx.options; a change there runs setup again.

import { createApi } from './client.ts';
import { describeError, NAMESPACE, TOOLS } from './tools.ts';

type Options = { workspace?: unknown; email?: unknown; token?: unknown };

type ToolContext = { signal?: AbortSignal };

type Editor = {
  namespace: (namespace: { name: string; description: string }) => void;
  add: (tool: {
    name: string;
    description: string;
    input: Record<string, unknown>;
    options: { namespace: string; codemode: boolean };
    execute: (input: unknown, context: ToolContext) => Promise<{ content: string }>;
  }) => void;
};

type PluginContext = {
  options?: Options;
  tool: { transform: (edit: (editor: Editor) => void) => Promise<unknown> };
};

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

const failure = (message: string) => ({ content: JSON.stringify({ error: message }) });

// The default export is the only export: OpenCode reads the module's exports as plugins.
export default {
  id: 'openchamber-bitbucket',
  setup: async (ctx: PluginContext) => {
    const options = ctx.options ?? {};
    const email = text(options.email);
    const token = text(options.token);
    const workspace = text(options.workspace);
    const api = email && token ? createApi({ email, token }) : null;

    await ctx.tool.transform((editor) => {
      editor.namespace({ name: NAMESPACE, description: 'Bitbucket Cloud: pull requests, branches, pipelines and build statuses.' });
      for (const tool of TOOLS) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.input,
          options: { namespace: NAMESPACE, codemode: true },
          async execute(input, context) {
            if (!api) return failure('Bitbucket is not set up: enter the Atlassian email and API token in the OpenCode plugin fields of Settings → Extensions → Bitbucket.');
            try {
              const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
              const result = await tool.run(args, { api, workspace, signal: context?.signal });
              // No output schema is declared, so the result travels as text only.
              return { content: JSON.stringify(result) };
            } catch (error) {
              return failure(describeError(error));
            }
          },
        });
      }
    });
  },
};
