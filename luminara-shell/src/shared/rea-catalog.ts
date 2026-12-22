import type { ReaJsonSchema, ReaPickMode } from "./rea";

export const REA_PINNED_VERSION = "7.2.0";
export const REA_INSTALL_HINT = `npm install -g rea-agents@${REA_PINNED_VERSION}`;
export const REA_ESTIMATED_INSTALL_MB = 210;

export interface ReaProviderEnvMeta {
  key: ReaProviderEnvKey;
  kind: "file" | "directory" | "url" | "text";
  placeholder: string;
}

/** Verified environment variable keys consumed by morluto/rea 7.x (and 6.x). */
export const REA_PROVIDER_ENV_META = [
  { key: "GHIDRA_INSTALL_DIR", kind: "directory", placeholder: "Extracted Ghidra 12.x root folder" },
  { key: "JAVA_HOME", kind: "directory", placeholder: "64-bit JDK root folder (for Ghidra / JADX)" },
  { key: "HOPPER_LAUNCHER_PATH", kind: "file", placeholder: "Hopper launcher path (macOS / Linux)" },
  { key: "REA_IDA_MCP_CONFIG", kind: "file", placeholder: "IDA MCP registration JSON file" },
  { key: "REA_KUNA_COMMAND", kind: "file", placeholder: "Kuna executable path (Linux / macOS)" },
  { key: "REA_JEB_MCP_URL", kind: "url", placeholder: "http://127.0.0.1:..." },
  { key: "REA_JADX_MCP_JAR", kind: "file", placeholder: "jadx-headless-mcp JAR file" },
  { key: "REA_ADB_PATH", kind: "file", placeholder: "adb executable path" },
  { key: "REA_APKTOOL_COMMAND", kind: "file", placeholder: "apktool launcher path" },
  { key: "REA_WABT_BIN_DIRECTORY", kind: "directory", placeholder: "WABT bin directory" },
  { key: "REA_TSHARK_COMMAND", kind: "file", placeholder: "tshark executable path" },
  { key: "REA_CAPINFOS_COMMAND", kind: "file", placeholder: "capinfos executable path" },
  { key: "REA_MITMDUMP_COMMAND", kind: "file", placeholder: "mitmdump executable path" },
  { key: "REA_SIGROK_COMMAND", kind: "file", placeholder: "sigrok-cli executable path" },
  { key: "REA_BINWALK_COMMAND", kind: "file", placeholder: "binwalk executable path" },
  { key: "REA_UNBLOB_COMMAND", kind: "file", placeholder: "unblob executable path" },
  { key: "REA_RIZIN_COMMAND", kind: "file", placeholder: "rizin executable path" },
  { key: "REA_OBJDUMP_COMMAND", kind: "file", placeholder: "objdump executable path" },
  { key: "REA_GDB_COMMAND", kind: "file", placeholder: "gdb executable path" },
  { key: "REA_CUTTER_BRIDGE_DIR", kind: "directory", placeholder: "Cutter bridge directory" },
  { key: "REA_PWNTOOLS_PYTHON", kind: "file", placeholder: "Python with pwntools" },
  { key: "REA_ILSPY_CMD_PATH", kind: "file", placeholder: "ilspycmd executable path" },
  { key: "REA_YARA_COMMAND", kind: "file", placeholder: "yara or yr executable path" },
  { key: "REA_WAKARU_COMMAND", kind: "file", placeholder: "wakaru executable path" },
  { key: "REA_BROWSER_EXECUTABLE", kind: "file", placeholder: "Chromium / Chrome executable path" },
  { key: "REA_AGENT_ENV_COMMAND", kind: "file", placeholder: "agent-env executable path" },
  { key: "REA_DOCKER_COMMAND", kind: "file", placeholder: "docker executable path" },
  { key: "REA_ANALYSIS_PROVIDER", kind: "text", placeholder: "auto, ghidra, hopper, ida, kuna" },
  { key: "REA_AGENT_RESULT_BUDGET_BYTES", kind: "text", placeholder: "32768 (default)" },
  { key: "REA_MCP_TOOL_CATALOG_PROFILE", kind: "text", placeholder: "full or hot-cold" }
] as const;

export const REA_PROVIDER_ENV_KEYS = REA_PROVIDER_ENV_META.map((m) => m.key) as unknown as readonly ReaProviderEnvKey[];
export type ReaProviderEnvKey = (typeof REA_PROVIDER_ENV_META)[number]["key"];

export const REA_CATEGORIES = [
  "All", "Web & Browser", "JS & Electron", "Network & Captures", "Native & Binary",
  "Android & Mobile", "Formats & Bytecode", "Firmware & UEFI", "Runtime & Debug", "Evidence & Compare", "Other"
] as const;

export type ReaCategory = (typeof REA_CATEGORIES)[number];

const REA_FAMILY_TO_CATEGORY: Record<string, Exclude<ReaCategory, "All">> = {
  browser: "Web & Browser",
  electron: "JS & Electron",
  "javascript-runtime": "JS & Electron",
  application: "JS & Electron",
  pcap: "Network & Captures",
  native: "Native & Binary",
  direct: "Native & Binary",
  enhanced: "Native & Binary",
  android: "Android & Mobile",
  adb: "Android & Mobile",
  apktool: "Android & Mobile",
  flutter: "Android & Mobile",
  jeb: "Android & Mobile",
  artifact: "Formats & Bytecode",
  managed: "Formats & Bytecode",
  firmware: "Firmware & UEFI",
  uefi: "Firmware & UEFI",
  frida: "Runtime & Debug",
  session: "Evidence & Compare"
};

export interface ReaPresetContract {
  id: string;
  label: string;
  tool: string;
  minVersion?: string;
  sampleArgs: Record<string, unknown>;
}

export const REA_PRESET_CONTRACTS: ReaPresetContract[] = [
  { id: "inspect", label: "Inspect page", tool: "inspect_web_page", sampleArgs: { include_script_sources: true, observation_ms: 1500 } },
  { id: "bundle", label: "Analyze bundle", tool: "analyze_web_bundle", sampleArgs: { include_script_sources: true, fetch_source_maps: false, observation_ms: 800 } },
  { id: "observe", label: "Observe 8s", tool: "observe_web_session", sampleArgs: { observation_ms: 8000 } },
  { id: "shot", label: "Screenshot", tool: "capture_web_screenshot", sampleArgs: {} },
  { id: "webmcp", label: "WebMCP tools", tool: "discover_webmcp_tools", sampleArgs: {} },
  { id: "cov", label: "Coverage 5s", tool: "observe_web_execution", sampleArgs: { observation_ms: 5000 } },
  { id: "listeners", label: "Event listeners", tool: "inspect_web_event_listeners", sampleArgs: { selector: "button" } },
  { id: "js", label: "Analyze JS folder", tool: "analyze_javascript_application", sampleArgs: { input_path: "/tmp/app", detail: "summary" } },
  { id: "desktop", label: "Desktop app", tool: "inspect_desktop_application", minVersion: "7.0.0", sampleArgs: { path: "/tmp/app", detail: "summary" } },
  { id: "exposure", label: "Audit exposure", tool: "audit_release_exposure", minVersion: "7.0.0", sampleArgs: { path: "/tmp/app" } },
  { id: "artifact", label: "Inspect file/dir", tool: "inspect_artifact", minVersion: "7.0.0", sampleArgs: { path: "/tmp/app.zip", detail: "summary" } },
  { id: "capture", label: "Network capture", tool: "inspect_web_network_capture", sampleArgs: { capture_path: "/tmp/trace.har", format: "har", detail: "summary" } },
  { id: "binary", label: "Open binary", tool: "open_binary", sampleArgs: { path: "/tmp/app.bin" } },
  { id: "apk", label: "Inspect APK", tool: "inspect_android_package", sampleArgs: { path: "/tmp/app.apk", detail: "summary" } },
  { id: "view", label: "Inspect analysis view", tool: "inspect_analysis_view", sampleArgs: { source: { kind: "retained-evidence", evidence_id: "ev_" + "a".repeat(64) }, view: { kind: "summary" } } },
  { id: "export-scripts", label: "Export scripts", tool: "export_web_scripts", sampleArgs: { capture_path: "/tmp/capture.json", output_directory: "/tmp/out" } }
];

export function inferCaptureFormat(filePath: string): "har" | "saz" | "mitmproxy" | "qlog" {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".saz")) return "saz";
  if (lower.endsWith(".qlog") || lower.endsWith(".sqlog")) return "qlog";
  if (lower.endsWith(".mitm") || lower.endsWith(".flow")) return "mitmproxy";
  return "har";
}

export function buildInspectViewArgs(evidenceId: string, view: Record<string, unknown> = { kind: "summary" }): Record<string, unknown> {
  return { source: { kind: "retained-evidence", evidence_id: evidenceId }, view };
}

export function buildCompareWebCapturesArgs(beforeId: string, afterId: string): Record<string, unknown> {
  return {
    before: { inspection: { kind: "retained-evidence", evidence_id: beforeId } },
    after: { inspection: { kind: "retained-evidence", evidence_id: afterId } }
  };
}

export function buildCompareArtifactsArgs(leftId: string, rightId: string): Record<string, unknown> {
  return {
    left: { kind: "retained-evidence", evidence_id: leftId },
    right: { kind: "retained-evidence", evidence_id: rightId }
  };
}

export function buildExportEnvArgs(evidenceId: string, outputDirectory: string, dryRun = true): Record<string, unknown> {
  return {
    source: { kind: "retained-evidence", evidence_id: evidenceId },
    output_directory: outputDirectory,
    dry_run: dryRun
  };
}

export function resolveSchemaRef(schema: ReaJsonSchema, root: ReaJsonSchema, depth = 0): ReaJsonSchema {
  if (!schema.$ref || depth > 8) return schema;
  const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(schema.$ref);
  if (!match) return schema;
  const bucket = match[1] === "$defs" ? root.$defs : root.definitions;
  const key = match[2].replace(/~1/g, "/").replace(/~0/g, "~");
  const target = bucket && Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : undefined;
  if (!target) return schema;
  const { $ref: _drop, ...rest } = schema;
  return resolveSchemaRef({ ...target, ...rest }, root, depth + 1);
}

/** Extract a literal value from either const or REA 7.x's portable single-value enum projection. */
export function getSchemaLiteral(schema: ReaJsonSchema): unknown {
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length === 1) return schema.enum[0];
  return undefined;
}

const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export function isSafeImageData(mimeType: string | undefined, data: string | undefined): boolean {
  if (!mimeType || !data || !SAFE_IMAGE_MIMES.has(mimeType.toLowerCase())) return false;
  return data.length <= 16_000_000 && /^[A-Za-z0-9+/=\r\n]+$/.test(data);
}

export function classifyReaTool(name: string, family?: string): Exclude<ReaCategory, "All"> {
  if (family && Object.prototype.hasOwnProperty.call(REA_FAMILY_TO_CATEGORY, family)) {
    const mapped = REA_FAMILY_TO_CATEGORY[family];
    if (family === "session" && /(frida|gdb|rizin_debug|cutter|process_|native_ui|native_calls|recorded_crash)/.test(name)) {
      return "Runtime & Debug";
    }
    if (family === "artifact" && name.includes("network_capture")) return "Network & Captures";
    return mapped;
  }
  if (/(^|_)(web|browser|webmcp)(_|$)/.test(name) && !name.includes("network_capture")) return "Web & Browser";
  if (/(javascript|electron|source_to_bundle|application_feature|export_shapes|environment_bundle|build_computer|build_capture|build_environment|build_task|build_checkpoint|build_consent|release_exposure)/.test(name)) return "JS & Electron";
  if (/(network_capture|packet|pcap|signal)/.test(name)) return "Network & Captures";
  if (/(android|adb|jeb|apktool|flutter|dart|harmony)/.test(name)) return "Android & Mobile";
  if (/(firmware|uefi|devicetree|esp_nvs)/.test(name)) return "Firmware & UEFI";
  if (/(wasm|evm|go_binary|rust_binary|sqlite|pe_|managed|macho|plist|keyed_archive|asset_catalog|interface_builder|signature|model_artifact|il2cpp|erlang|deb_package|nuget|vsix|oci_image|python_|uniffi|labview|baml|evtx|ntfs|windows_shortcut|v8_code_cache|gpu_code|maven_gradle|api_contract|protobuf|byte_entropy|file_strings|artifact|yara)/.test(name)) return "Formats & Bytecode";
  if (/(frida|gdb|rizin_debug|cutter|process_scenario|process_captures|native_ui|native_calls|recorded_crash|playwright_trace)/.test(name)) return "Runtime & Debug";
  if (/(evidence|unknown|compare_|reconstruct|obligation|coverage|verify_|inspect_analysis_view|correlate_|find_changed|cluster_|guided_workflows|guidance|analysis_settings|reset_investigation|discover_tools|binary_session)/.test(name)) return "Evidence & Compare";
  if (/(binary|procedure|address|bookmark|comment|xref|decompile|objc|swift|segment|string|native|function|call_graph|call_path|objdump|rizin|dylib|document|feature|navigation|architectures|names|bytes|elf_|dwarf|kernel_)/.test(name)) return "Native & Binary";
  return "Other";
}

export function formatReaDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatByteSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function isPathField(fieldName: string): ReaPickMode | null {
  const lower = fieldName.toLowerCase();
  if (lower.includes("directory") || lower.endsWith("_dir") || lower === "dir" || lower === "cwd") return "directory";
  if (lower === "output_path" || lower === "destination" || lower === "save_path") return "save";
  if (lower === "path" || lower.endsWith("_path") || lower.endsWith("path") || lower === "file" || lower === "binary" || lower === "executable") return "file";
  return null;
}
