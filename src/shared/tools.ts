import { z } from 'zod';

/**
 * Agent-facing tool surface. Names and parameters deliberately follow the Claude in Chrome tool
 * set (navigate / computer / read_page / find / form_input …) so models that already know those
 * tools use these correctly without extra prompting.
 *
 * The same shapes are used by the MCP server (to advertise tools) and by the extension (to
 * validate incoming calls).
 */

const tabId = z
  .number()
  .int()
  .optional()
  .describe("Tab to act on. Must belong to this session's tab group. Defaults to the group's active tab.");

const coordinate = z
  .tuple([z.number(), z.number()])
  .describe('[x, y] in pixels of the most recent screenshot of this tab.');

export const COMPUTER_ACTIONS = [
  'screenshot',
  'zoom',
  'left_click',
  'right_click',
  'double_click',
  'triple_click',
  'hover',
  'left_click_drag',
  'type',
  'key',
  'scroll',
  'scroll_to',
  'wait',
] as const;

export const toolShapes = {
  tabs_context: {
    createIfEmpty: z
      .boolean()
      .optional()
      .describe('Create a new window with a Devin tab group if this session has none yet.'),
  },
  tabs_create: {
    url: z.string().optional().describe('Optional URL to open. Defaults to about:blank.'),
  },
  tabs_close: {
    tabId: z.number().int().describe('Tab to close. Must belong to this session\'s tab group.'),
  },
  navigate: {
    url: z
      .string()
      .describe('URL to open. Scheme defaults to https://. Use "back" or "forward" for history navigation.'),
    tabId,
  },
  computer: {
    action: z.enum(COMPUTER_ACTIONS).describe(
      'screenshot: capture the viewport. zoom: capture `region` at full resolution. ' +
        'left_click/right_click/double_click/triple_click/hover: at `coordinate` or element `ref`. ' +
        'left_click_drag: from `start_coordinate` to `coordinate`. type: insert `text` at the focus. ' +
        'key: press `text` keys, space-separated, e.g. "Enter", "ctrl+a", "Tab Tab". ' +
        'scroll: wheel at `coordinate` in `scroll_direction` by `scroll_amount` ticks. ' +
        'scroll_to: scroll element `ref` into view. wait: sleep `duration` seconds (max 10).',
    ),
    tabId,
    coordinate: coordinate.optional(),
    start_coordinate: coordinate.optional().describe('Drag start [x, y] for left_click_drag.'),
    ref: z.string().optional().describe('Element reference such as "ref_12" from read_page or find. Used instead of coordinate.'),
    text: z.string().optional().describe('Text for type, or keys for key.'),
    modifiers: z
      .string()
      .optional()
      .describe('Modifier keys held during a click, joined with "+": ctrl, shift, alt, cmd/meta.'),
    scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
    scroll_amount: z.number().int().min(1).max(30).optional().describe('Scroll ticks (default 3).'),
    repeat: z.number().int().min(1).max(100).optional().describe('Repeat count for key.'),
    duration: z.number().min(0).max(10).optional().describe('Seconds to wait for wait.'),
    region: z
      .tuple([z.number(), z.number(), z.number(), z.number()])
      .optional()
      .describe('[x0, y0, x1, y1] screenshot-pixel rectangle for zoom.'),
  },
  form_input: {
    ref: z.string().describe('Element reference from read_page or find.'),
    value: z
      .union([z.string(), z.boolean(), z.number()])
      .describe('Value to set. Boolean for checkboxes/radios; option value or visible text for selects.'),
    tabId,
  },
  file_upload: {
    paths: z.array(z.string()).min(1).describe('Absolute paths of local files to attach.'),
    ref: z.string().describe('Reference of an <input type="file"> element.'),
    tabId,
  },
  read_page: {
    tabId,
    filter: z
      .enum(['interactive', 'all'])
      .optional()
      .describe('"interactive" returns only controls (buttons, links, inputs). Default "all".'),
    depth: z.number().int().min(1).max(50).optional().describe('Max tree depth (default 15).'),
    ref_id: z.string().optional().describe('Only return the subtree under this element reference.'),
    max_chars: z.number().int().min(1000).optional().describe('Output budget (default 50000).'),
  },
  find: {
    query: z.string().describe('What to look for, e.g. "search box", "submit button", "email field".'),
    tabId,
  },
  get_page_text: {
    tabId,
    max_chars: z.number().int().min(1000).optional().describe('Output budget (default 50000).'),
  },
  read_console_messages: {
    tabId,
    pattern: z.string().optional().describe('Regex to filter messages.'),
    onlyErrors: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional().describe('Default 100.'),
    clear: z.boolean().optional().describe('Clear the buffer after reading.'),
  },
  read_network_requests: {
    tabId,
    urlPattern: z.string().optional().describe('Substring or regex to filter request URLs.'),
    limit: z.number().int().min(1).max(500).optional().describe('Default 100.'),
    clear: z.boolean().optional().describe('Clear the buffer after reading.'),
  },
  javascript_tool: {
    text: z
      .string()
      .describe('JavaScript to evaluate in the page. Top-level await works; the last expression is returned.'),
    tabId,
  },
  resize_window: {
    width: z.number().int().min(200),
    height: z.number().int().min(200),
    tabId,
  },
  browser_batch: {
    actions: z
      .array(z.object({ name: z.string(), input: z.record(z.string(), z.unknown()) }))
      .min(1)
      .max(20)
      .describe('Tool calls to run sequentially; stops at the first error. browser_batch cannot be nested.'),
  },
} as const;

export type ToolName = keyof typeof toolShapes;
export type ToolArgs<T extends ToolName> = z.infer<z.ZodObject<(typeof toolShapes)[T]>>;

export const toolDescriptions: Record<ToolName, string> = {
  tabs_context:
    "List the tabs in this Devin session's Chrome tab group. Call this first. Pass createIfEmpty: true to open a new window with a tab group when there is none. Devin can only act on tabs in its own group.",
  tabs_create: "Open a new tab in this session's tab group.",
  tabs_close: "Close a tab in this session's tab group.",
  navigate:
    'Navigate a tab to a URL (or "back"/"forward") and wait for the page to load. Opens a session tab automatically if needed.',
  computer:
    'Mouse, keyboard and screenshot control of a tab, driven through the Chrome DevTools Protocol so events are trusted. Prefer element refs from read_page/find over coordinates. Coordinates refer to the most recent screenshot.',
  form_input:
    'Set the value of a form control (input, textarea, select, checkbox, radio, contenteditable) by reference, firing input/change events. Faster and more reliable than typing.',
  file_upload: 'Attach local files to an <input type="file"> element.',
  read_page:
    'Accessibility-style tree of the page with element references (ref_N) usable by computer, form_input and file_upload. Sensitive field values are redacted.',
  find: 'Find elements matching a short description. Returns up to 20 matches with references.',
  get_page_text: 'Readable plain text of the page (main/article content when present).',
  read_console_messages: 'Console messages and uncaught exceptions captured for a tab since Devin attached to it.',
  read_network_requests: 'Network requests captured for a tab since Devin attached to it.',
  javascript_tool: 'Evaluate JavaScript in the page context and return the result as JSON.',
  resize_window: "Resize the window containing the tab.",
  browser_batch:
    'Run several browser tool calls in one round trip, e.g. click then type then screenshot. Coordinates refer to the screenshot taken before the batch.',
};

/** What the extension actually receives for file_upload: the MCP server inlines the file bytes. */
export const extensionFileUploadShape = {
  ref: z.string(),
  tabId,
  files: z.array(z.object({ name: z.string(), mimeType: z.string(), data: z.string() })).min(1),
};
