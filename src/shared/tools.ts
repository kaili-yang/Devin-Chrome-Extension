import * as z from 'zod';

/**
 * Agent-facing tool surface. Names and parameters deliberately follow the Claude in Chrome tool
 * set (navigate / computer / read_page / find / form_input …) so models that already know those
 * tools use these correctly without extra prompting.
 *
 * The same shapes are used by the MCP server (to advertise tools) and by the extension (to
 * validate incoming calls).
 */

const tabId = z.number().int().describe("Tab to act on. Must belong to this session's tab group; get ids from tabs_context_mcp.");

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
  tabs_context_mcp: {
    createIfEmpty: z
      .boolean()
      .optional()
      .describe('Create a new window with a Devin tab group if this session has none yet.'),
  },
  tabs_create_mcp: {
    url: z.string().optional().describe('Optional URL to open. Defaults to about:blank.'),
  },
  tabs_close_mcp: {
    tabId,
  },
  navigate: {
    url: z
      .string()
      .describe('URL to open. Scheme defaults to https://. Use "back" or "forward" for history navigation.'),
    tabId: tabId.optional().describe('Required for back/forward. When omitted for a URL, the session tab is used, created if needed.'),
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
    scroll_amount: z.number().int().min(1).max(10).optional().describe('Scroll ticks (default 3).'),
    repeat: z.number().int().min(1).max(100).optional().describe('Repeat count for key.'),
    duration: z.number().min(0).max(10).optional().describe('Seconds to wait for wait.'),
    region: z
      .tuple([z.number(), z.number(), z.number(), z.number()])
      .optional()
      .describe('[x0, y0, x1, y1] screenshot-pixel rectangle for zoom.'),
    scale: z.number().min(0.1).max(1).optional().describe('screenshot/zoom only: shrink the returned image. Coordinates always refer to the full-size screenshot.'),
    save_to_disk: z.boolean().optional().describe('screenshot/zoom only: also save the image to a file and return its path.'),
    action_summary: z.string().optional().describe('A few words saying what this action does.'),
  },
  form_input: {
    ref: z.string().describe('Element reference from read_page or find.'),
    value: z
      .union([z.string(), z.boolean(), z.number()])
      .describe('Value to set. Boolean for checkboxes/radios; option value or visible text for selects.'),
    tabId,
    action_summary: z.string().optional().describe('A few words saying what this form fill does.'),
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
    action: z.literal('javascript_exec').describe('Must be "javascript_exec".'),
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
  upload_image: {
    imageId: z.string().describe('Id of a recent screenshot, as reported by the computer tool.'),
    tabId,
    ref: z.string().optional().describe('A file input or drop target. Give ref or coordinate, not both.'),
    coordinate: coordinate.optional().describe('Where to drop the image, in screenshot pixels. Give ref or coordinate, not both.'),
    filename: z.string().optional().describe('File name shown to the page (default image.jpg).'),
  },
  gif_creator: {
    action: z.enum(['start_recording', 'stop_recording', 'export', 'clear']),
    tabId,
    download: z.boolean().optional().describe('Set true for export: the GIF is saved to a file on this computer.'),
    filename: z.string().optional().describe('File name for export (default recording-<time>.gif).'),
    options: z
      .object({
        showClickIndicators: z.boolean().optional(),
        showDragPaths: z.boolean().optional(),
        showActionLabels: z.boolean().optional(),
        showProgressBar: z.boolean().optional(),
        showWatermark: z.boolean().optional(),
        quality: z.number().int().min(1).max(30).optional().describe('1-30, lower is better (default 10).'),
      })
      .optional(),
  },
  update_plan: {
    domains: z.array(z.string()).min(1).max(20).describe('Sites the task needs, e.g. "github.com".'),
    approach: z.array(z.string()).min(1).max(12).describe('Short high-level steps of what you will do.'),
  },
  shortcuts_list: {},
  shortcuts_execute: {
    shortcutId: z.string().optional(),
    command: z.string().optional().describe('Command name of the shortcut, without a leading slash.'),
  },
  list_connected_browsers: {},
  select_browser: {
    deviceId: z.string().describe('A deviceId from list_connected_browsers.'),
  },
  switch_browser: {},
} as const;

/** Tools the MCP server answers itself; they are about which browser to talk to. */
export const HOST_TOOLS = ['list_connected_browsers', 'select_browser', 'switch_browser'] as const;

export type ToolName = keyof typeof toolShapes;
export type ToolArgs<T extends ToolName> = z.infer<z.ZodObject<(typeof toolShapes)[T]>>;

export const toolDescriptions: Record<ToolName, string> = {
  tabs_context_mcp:
    "List the tabs in this Devin session's Chrome tab group. Call this first. Pass createIfEmpty: true to open a new window with a tab group when there is none. Devin can only act on tabs in its own group.",
  tabs_create_mcp: "Open a new tab in this session's tab group.",
  tabs_close_mcp: "Close a tab in this session's tab group.",
  navigate:
    'Navigate a tab to a URL (or "back"/"forward") and wait for the page to load. Opens a session tab automatically if needed.',
  computer:
    'Mouse, keyboard and screenshot control of a tab, driven through the Chrome DevTools Protocol so events are trusted. confirm/prompt/leave-page dialogs are cancelled automatically. Prefer element refs from read_page/find over coordinates. Coordinates refer to the most recent screenshot.',
  form_input:
    'Set the value of a form control (input, textarea, select, checkbox, radio, contenteditable) by reference, firing input/change events. Faster and more reliable than typing.',
  file_upload: 'Attach local files to an <input type="file"> element. Only files inside the working directory (or folders the user allowed), 10 MB in total; hidden and key files are refused.',
  read_page:
    'Accessibility-style tree of the page with element references (ref_N) usable by computer, form_input and file_upload. Sensitive field values are redacted.',
  find: 'Find elements matching a short description. Returns up to 20 matches with references.',
  get_page_text: 'Readable plain text of the page (main/article content when present).',
  read_console_messages: 'Console messages and uncaught exceptions captured for a tab since Devin attached to it.',
  read_network_requests: 'Network requests captured for a tab since Devin attached to it.',
  javascript_tool: 'Evaluate JavaScript in the page context and return the result as JSON. Off until the user enables it in the extension popup.',
  resize_window: "Resize the window containing the tab.",
  upload_image: 'Attach a recent screenshot to a file input (ref) or drop it onto a spot on the page (coordinate).',
  gif_creator:
    'Record the actions in the tab group as an animated GIF: start_recording, act and take screenshots, stop_recording, then export with download: true.',
  update_plan:
    'Show the user your plan and the sites it needs, and ask them to approve all of those sites for this session at once.',
  shortcuts_list: 'List the shortcuts (saved instructions) the user created in the extension options.',
  shortcuts_execute: 'Get the instructions of one saved shortcut, then carry them out with the browser tools.',
  list_connected_browsers: 'List the browser profiles that are connected, with their deviceId and name.',
  select_browser: 'Choose which connected browser this session controls.',
  switch_browser: 'Ask every connected browser to show a Connect button and use the one the user clicks (waits up to 100 s).',
  browser_batch:
    'Run several browser tool calls in one round trip, e.g. click then type then screenshot. Coordinates refer to the screenshot taken before the batch.',
};

/** What the extension actually receives for file_upload: the MCP server inlines the file bytes. */
export const extensionFileUploadShape = {
  ref: z.string(),
  tabId,
  files: z.array(z.object({ name: z.string(), mimeType: z.string(), data: z.string() })).min(1),
};
