import { sessionRequest } from "../session-request";
import { ApiClientError, apiClient, resolveApiUrl } from "./client";
import { publishRuntimeInvalidation } from "../runtimeInvalidation";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ServiceType = "text" | "image" | "video" | "audio";
export type AdapterProfileID = "openai" | "ark" | "dashscope" | "dmxapi" | "custom";
export type GatewayProtocol = "openai_compatible" | "newapi" | "native";
export type AdapterRuntime = "go" | "ts";

export type ProviderIcon = {
  key?: string;
  url?: string;
};

/** Admin view — encrypted API key never returned, only hint. */
export type ProviderConfig = {
  id: string;
  service_type: ServiceType;
  vendor: string;
  name: string;
  api_spec: string;
  protocol: GatewayProtocol;
  base_url: string;
  api_key_set: boolean;
  api_key_hint: string;
  submit_endpoint: string;
  query_endpoint: string;
  model_list: string[];
  default_model: string;
  priority: number;
  is_default: boolean;
  status: "enabled" | "disabled";
  capabilities: ServiceType[];
  parameter_schema?: ModelParameterSchema;
  /** Effective per-call price in credits (configured value, or default 1). */
  credit_cost?: number;
  adapter_runtime: AdapterRuntime;
  adapter_code?: string;
  adapter_checksum?: string;
  icon_key?: string;
  icon_url?: string;
  created_at: string;
  updated_at: string;
  /** Channel-health snapshot (migration 011). Backend populates these so
   *  admins can see at a glance which channels are sick. */
  failure_count: number;
  last_failure_at?: string;
  last_error_msg?: string;
  last_error_code?: string;
  last_success_at?: string;
  cooldown_until?: string;
  consecutive_cooldowns: number;
};

/** Result of POST /api/admin/provider-configs/:id/test */
export type ChannelTestResult = {
  ok: boolean;
  http_status: number;
  latency_ms: number;
  error_msg?: string;
};

function normalizeChannelTestResultPayload(value: unknown): ChannelTestResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const candidate = record.data && typeof record.data === "object"
    ? record.data as Record<string, unknown>
    : record;
  if (typeof candidate.ok !== "boolean") return null;
  const httpStatus = Number(candidate.http_status ?? candidate.httpStatus ?? 0);
  const latencyMs = Number(candidate.latency_ms ?? candidate.latencyMs ?? 0);
  const errorMsg = candidate.error_msg ?? candidate.errorMsg;
  return {
    ok: candidate.ok,
    http_status: Number.isFinite(httpStatus) ? httpStatus : 0,
    latency_ms: Number.isFinite(latencyMs) ? latencyMs : 0,
    error_msg: typeof errorMsg === "string" ? errorMsg : undefined,
  };
}

/** User app view — minimal info. */
export type AppProviderConfig = {
  id: string;
  service_type: ServiceType;
  vendor: string;
  name: string;
  protocol?: GatewayProtocol;
  capabilities?: ServiceType[];
  parameter_schema?: ModelParameterSchema;
  icon_key?: string;
  icon_url?: string;
  model_list: string[];
  default_model: string;
  priority: number;
};

export type ProviderModelPresentation = {
  displayNames: Map<string, string>;
  hiddenModels: Set<string>;
};

/**
 * Read the user-facing model name configured by the administrator while
 * keeping the provider's real model id as the value sent to the API.
 *
 * Provider imports historically used several id fields, so this deliberately
 * accepts all shapes already understood by the admin model editor.
 */
export function getProviderModelPresentation(
  configs: readonly Pick<AppProviderConfig, "parameter_schema">[],
): ProviderModelPresentation {
  const displayNames = new Map<string, string>();
  const hiddenModels = new Set<string>();

  for (const config of configs) {
    const schema = config.parameter_schema;
    const rawModels = Array.isArray(schema?.vendor_models)
      ? schema.vendor_models
      : Array.isArray(schema?.vendor_all_models)
        ? schema.vendor_all_models
        : [];

    for (const raw of rawModels) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      const modelID = String(
        entry.modelName ?? entry.model_name ?? entry.model ?? entry.id ?? "",
      ).trim();
      if (!modelID) continue;
      if (entry.hidden === true) hiddenModels.add(modelID);

      const displayName = typeof entry.name === "string" ? entry.name.trim() : "";
      if (displayName && !displayNames.has(modelID)) {
        displayNames.set(modelID, displayName);
      }
    }
  }

  return { displayNames, hiddenModels };
}

export function getProviderModelDisplayName(
  modelID: string,
  presentation: Pick<ProviderModelPresentation, "displayNames">,
): string {
  return presentation.displayNames.get(modelID) ?? modelID;
}

/**
 * 一个供应商是否服务某服务类型。中转站可在一个配置里混挂多类型模型：其主
 * service_type 之外，capabilities(随所挂模型类型自动聚合)里声明的类型也算数。
 */
export function providerServesType(
  pc: { service_type: ServiceType; capabilities?: ServiceType[] | null },
  serviceType: ServiceType,
): boolean {
  return pc.service_type === serviceType || (pc.capabilities?.includes(serviceType) ?? false);
}

/**
 * 某个模型在其供应商内的服务类型：优先读管理端「编辑模型」写入 parameter_schema
 * .vendor_models[].type 的 per-model 类型；没有记录时退回供应商主 service_type。
 */
export function modelServiceType(
  pc: { service_type: ServiceType; parameter_schema?: ModelParameterSchema | null },
  modelName: string,
): ServiceType {
  const schema = pc.parameter_schema as
    | { vendor_models?: unknown[]; vendor_all_models?: unknown[] }
    | undefined
    | null;
  const list = Array.isArray(schema?.vendor_models)
    ? schema!.vendor_models
    : Array.isArray(schema?.vendor_all_models)
      ? schema!.vendor_all_models
      : [];
  for (const raw of list) {
    if (raw && typeof raw === "object") {
      const m = raw as { modelName?: unknown; type?: unknown };
      if (m.modelName === modelName && typeof m.type === "string") {
        return m.type as ServiceType;
      }
    }
  }
  return pc.service_type;
}

/** Create/Update payload. */
export type ProviderConfigPayload = {
  service_type: ServiceType;
  vendor: string;
  name: string;
  api_spec?: string;
  protocol?: GatewayProtocol;
  base_url: string;
  api_key?: string;
  submit_endpoint?: string;
  query_endpoint?: string;
  model_list?: string[];
  default_model?: string;
  priority?: number;
  is_default?: boolean;
  status?: "enabled" | "disabled";
  capabilities?: ServiceType[];
  parameter_schema?: ModelParameterSchema;
  /** Per-call price in credits. Omit to keep the current value. */
  credit_cost?: number;
  adapter_runtime?: AdapterRuntime;
  adapter_code?: string;
  icon_key?: string;
  icon_url?: string;
};

export type ProviderConfigTSImportPreview = {
  id?: string;
  service_type: ServiceType;
  vendor: string;
  name: string;
  api_spec: string;
  protocol: GatewayProtocol;
  base_url: string;
  submit_endpoint?: string;
  query_endpoint?: string;
  model_list: string[];
  default_model?: string;
  capabilities?: ServiceType[];
  parameter_schema?: ModelParameterSchema;
  icon?: ProviderIcon;
};

export type ModelParameterSchema = {
  /** Per-call price in credits (config-level; per-model overrides live in
   *  models.<name>.credit_cost). */
  credit_cost?: number;
	/** Optional LAN ComfyUI worker-pool metadata. Configs with the same
	 * compute_pool are one logical provider; the backend picks a healthy,
	 * least-loaded worker immediately before submission. */
	compute_pool?: string;
	worker_name?: string;
	max_concurrency?: number;
  allowed_parameters?: string[];
  defaults?: Record<string, unknown>;
  vendor_id?: string;
  vendor_version?: string;
  vendor_author?: string;
  vendor_description?: string;
  vendor_inputs?: unknown[];
  vendor_input_values?: Record<string, unknown>;
  vendor_models?: unknown[];
  vendor_all_models?: unknown[];
  models?: Record<string, ModelParameterSchema>;
  parameter_aliases?: Record<string, string>;
  parameterAliases?: Record<string, string>;
  model_routes?: Array<{ match: Record<string, unknown>; model: string }>;
  modelRoutes?: Array<{ match: Record<string, unknown>; model: string }>;
  request_format?: string;
  requestFormat?: string;
  reference_request_format?: string;
  referenceRequestFormat?: string;
  quality_options?: string[];
  qualityOptions?: string[];
  size_options?: string[];
  sizeOptions?: string[];
  aspect_ratio_options?: string[];
  aspectRatioOptions?: string[];
  resolution_options?: string[];
  resolutionOptions?: string[];
  duration_options?: number[];
  durationOptions?: number[];
  output_format_options?: string[];
  outputFormatOptions?: string[];
  supports_quality?: boolean;
  supportsQuality?: boolean;
  supports_size?: boolean;
  supportsSize?: boolean;
  supports_aspect_ratio?: boolean;
  supportsAspectRatio?: boolean;
  supports_auto_aspect?: boolean;
  supportsAutoAspect?: boolean;
  supports_resolution?: boolean;
  supportsResolution?: boolean;
  supports_duration?: boolean;
  supportsDuration?: boolean;
  supports_output_format?: boolean;
  supportsOutputFormat?: boolean;
};

// ---------------------------------------------------------------------------
// Vendor templates (frontend constants)
// ---------------------------------------------------------------------------

export type VendorTemplate = {
  vendor: string;
  label: string;
  baseURL: string;
  apiSpec: AdapterProfileID;
  protocol?: GatewayProtocol;
  models: string[];
  submitEndpoint?: string;
  queryEndpoint?: string;
  parameterSchema?: ModelParameterSchema;
  /** 品牌图标 key（ModelBrandIcon 的 icon_key）。渠道归属和品牌不一致时用 —
   *  例如「可灵 · 阿里云百炼」：vendor 是 Alibaba（渠道），图标是 kling。 */
  iconKey?: string;
};

export function supportsCustomSubmitQueryEndpoints(apiSpec: string): boolean {
  return apiSpec === "custom";
}

export function getEndpointPreview(
  serviceType: ServiceType,
  apiSpec: string,
  submitEndpoint = "",
  queryEndpoint = "",
  baseURL = "",
): string {
  const profile =
    apiSpec === "ark" ? "ark" : apiSpec === "dashscope" ? "dashscope" : apiSpec === "dmxapi" ? "dmxapi" : apiSpec === "custom" ? "custom" : "openai";
  const customSubmit = submitEndpoint.trim();
  const customQuery = queryEndpoint.trim();
  const isRelayBases = baseURL.toLowerCase().includes("relaybases");

  if (serviceType === "image") {
    if (profile === "custom" && customQuery) {
      return `提交 ${customSubmit || "/images/generations"} · 查询 ${customQuery}`;
    }
    const gen =
      profile === "custom" && customSubmit
        ? customSubmit
        : isRelayBases
          ? "/v1/images/generations"
          : "/images/generations";
    let edit =
      profile === "ark"
        ? "/images/generations"
        : isRelayBases
          ? "/v1/images/edits"
          : "/images/edits";
    if (profile === "custom" && customSubmit) {
      const lower = customSubmit.toLowerCase();
      const trimmed = customSubmit.replace(/\/+$/, "");
      if (lower.includes("edit")) {
        edit = customSubmit;
      } else if (trimmed.toLowerCase().endsWith("/generations")) {
        edit = `${trimmed.slice(0, -"/generations".length)}/edits`;
      }
    }
    return `生成 ${gen} · 编辑 ${edit}`;
  }

  if (serviceType === "video") {
    const submit =
      profile === "custom" && customSubmit
        ? customSubmit
        : profile === "ark"
          ? "/contents/generations/tasks"
          : profile === "dashscope"
            ? "/services/aigc/video-generation/video-synthesis"
            : profile === "dmxapi"
              ? "/responses"
              : "/videos";
    const query =
      profile === "custom" && customQuery
        ? customQuery
        : profile === "ark"
          ? "/contents/generations/tasks/{taskId}"
          : profile === "dashscope"
            ? "/tasks/{taskId}"
            : profile === "dmxapi"
              ? "/responses (POST · model=seedance-2-0-get)"
              : "/videos/{taskId}";
    return `提交 ${submit} · 查询 ${query}`;
  }

  const textSubmit =
    profile === "custom" && customSubmit ? customSubmit : "/chat/completions";
  return `提交 ${textSubmit}`;
}

const GPT_IMAGE_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "prompt", "n", "size", "quality", "background", "output_format", "moderation"],
  quality_options: ["Auto", "High", "Medium", "Low"],
  size_options: ["auto", "1024x1024", "1536x1024", "1024x1536"],
  output_format_options: ["png", "jpeg", "webp"],
  supports_quality: true,
  supports_aspect_ratio: true,
  supports_auto_aspect: true,
  supports_output_format: true,
  defaults: {
    quality: "Auto",
    size: "auto",
    background: "auto",
    output_format: "png",
  },
};

const APIFOX_IMAGE_RELAY_SCHEMA: ModelParameterSchema = {
  reference_request_format: "chat_completions_image",
  allowed_parameters: ["model", "prompt", "n", "aspect_ratio", "output_resolution"],
  parameter_aliases: {
    aspect_ratio: "aspect_ratio",
    resolution: "output_resolution",
  },
  aspect_ratio_options: ["1:1", "5:4", "4:5", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9"],
  resolution_options: ["1K", "2K", "4K"],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  defaults: {
    aspect_ratio: "1:1",
    output_resolution: "1K",
  },
  models: {
    "gpt-image-2": {
      allowed_parameters: ["model", "prompt", "n", "aspect_ratio", "output_resolution"],
      parameter_aliases: { aspect_ratio: "aspect_ratio", resolution: "output_resolution" },
      aspect_ratio_options: ["1:1", "5:4", "4:5", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9"],
      resolution_options: ["1K", "2K", "4K"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      defaults: { aspect_ratio: "1:1", output_resolution: "1K" },
    },
    "gemini-3.0-pro-image": {
      allowed_parameters: ["model", "prompt", "n", "aspect_ratio", "output_resolution"],
      parameter_aliases: { aspect_ratio: "aspect_ratio", resolution: "output_resolution" },
      aspect_ratio_options: ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16"],
      resolution_options: ["1K", "2K", "4K"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      defaults: { aspect_ratio: "1:1", output_resolution: "1K" },
      model_routes: [{ match: { output_resolution: "4K" }, model: "gemini-3.0-pro-image 4K" }],
    },
    "gemini-3.0-pro-image 4K": {
      allowed_parameters: ["model", "prompt", "n", "aspect_ratio", "output_resolution"],
      parameter_aliases: { aspect_ratio: "aspect_ratio", resolution: "output_resolution" },
      aspect_ratio_options: ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16"],
      resolution_options: ["4K"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      defaults: { aspect_ratio: "1:1", output_resolution: "4K" },
    },
    "Nano Banana 2": {
      allowed_parameters: ["model", "prompt", "n", "aspect_ratio", "output_resolution"],
      parameter_aliases: { aspect_ratio: "aspect_ratio", resolution: "output_resolution" },
      aspect_ratio_options: ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16"],
      resolution_options: ["1K", "2K", "4K"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      defaults: { aspect_ratio: "1:1", output_resolution: "1K" },
      model_routes: [{ match: { output_resolution: "4K" }, model: "Nano Banana 2 4K" }],
    },
    "Nano Banana 2 4K": {
      allowed_parameters: ["model", "prompt", "n", "aspect_ratio", "output_resolution"],
      parameter_aliases: { aspect_ratio: "aspect_ratio", resolution: "output_resolution" },
      aspect_ratio_options: ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16"],
      resolution_options: ["4K"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      defaults: { aspect_ratio: "1:1", output_resolution: "4K" },
    },
  },
};

const MANJU_CHAT_IMAGE_SCHEMA: ModelParameterSchema = {
  request_format: "chat_completions_image",
  allowed_parameters: ["model", "messages", "stream", "aspect_ratio", "output_resolution"],
  parameter_aliases: {
    aspect_ratio: "aspect_ratio",
    resolution: "output_resolution",
  },
  aspect_ratio_options: ["1:1", "5:4", "4:5", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9"],
  resolution_options: ["1K", "2K", "4K"],
  supports_aspect_ratio: true,
  supports_auto_aspect: true,
  supports_resolution: true,
  defaults: {
    stream: false,
    aspect_ratio: "auto",
  },
  models: {
    "GPT Image 2": {
      request_format: "chat_completions_image",
      allowed_parameters: ["model", "messages", "stream", "aspect_ratio"],
      parameter_aliases: { aspect_ratio: "aspect_ratio" },
      aspect_ratio_options: ["1:1", "5:4", "4:5", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9"],
      supports_aspect_ratio: true,
      supports_auto_aspect: true,
      defaults: { stream: false, aspect_ratio: "auto" },
    },
    "gemini-2.5-flash-image": {
      request_format: "chat_completions_image",
      allowed_parameters: ["model", "messages", "stream", "output_resolution"],
      parameter_aliases: { resolution: "output_resolution" },
      resolution_options: ["1K"],
      supports_resolution: true,
      defaults: { stream: false, output_resolution: "1K" },
    },
    "gemini-3.0-pro-image": {
      request_format: "chat_completions_image",
      allowed_parameters: ["model", "messages", "stream", "output_resolution"],
      parameter_aliases: { resolution: "output_resolution" },
      resolution_options: ["1K", "2K", "4K"],
      supports_resolution: true,
      defaults: { stream: false, output_resolution: "1K" },
      model_routes: [{ match: { output_resolution: "4K" }, model: "gemini-3.0-pro-image 4K" }],
    },
    "gemini-3.0-pro-image 4K": {
      request_format: "chat_completions_image",
      allowed_parameters: ["model", "messages", "stream", "output_resolution"],
      parameter_aliases: { resolution: "output_resolution" },
      resolution_options: ["4K"],
      supports_resolution: true,
      defaults: { stream: false, output_resolution: "4K" },
    },
    "Nano Banana 2": {
      request_format: "chat_completions_image",
      allowed_parameters: ["model", "messages", "stream", "output_resolution"],
      parameter_aliases: { resolution: "output_resolution" },
      resolution_options: ["1K", "2K", "4K"],
      supports_resolution: true,
      defaults: { stream: false, output_resolution: "1K" },
      model_routes: [{ match: { output_resolution: "4K" }, model: "Nano Banana 2 4K" }],
    },
    "Nano Banana 2 4K": {
      request_format: "chat_completions_image",
      allowed_parameters: ["model", "messages", "stream", "output_resolution"],
      parameter_aliases: { resolution: "output_resolution" },
      resolution_options: ["4K"],
      supports_resolution: true,
      defaults: { stream: false, output_resolution: "4K" },
    },
  },
};

const OPENAI_IMAGE_SCHEMA: ModelParameterSchema = {
  models: {
    "gpt-image-1": GPT_IMAGE_SCHEMA,
    "gpt-image-2": GPT_IMAGE_SCHEMA,
    "dall-e-3": {
      allowed_parameters: ["model", "prompt", "n", "size", "quality", "response_format"],
      quality_options: ["standard", "hd"],
      size_options: ["1024x1024", "1792x1024", "1024x1792"],
      supports_quality: true,
      supports_aspect_ratio: true,
      supports_output_format: false,
      defaults: { quality: "standard", size: "1024x1024" },
    },
    "dall-e-2": {
      allowed_parameters: ["model", "prompt", "n", "size", "response_format"],
      size_options: ["256x256", "512x512", "1024x1024"],
      supports_aspect_ratio: true,
      supports_output_format: false,
      defaults: { size: "1024x1024" },
    },
  },
};

const MANJU_MINIMAX_H3_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "input_reference"],
  aspect_ratio_options: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
  resolution_options: ["2k"],
  duration_options: [10, 15],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  supports_duration: true,
  defaults: {
    duration: 10,
    aspect_ratio: "16:9",
    resolution: "2k",
    audio: true,
    input_reference_min: 2,
    input_reference_max: 5,
  },
  models: {
    "MiniMax H3": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "input_reference"],
      aspect_ratio_options: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      resolution_options: ["2k"],
      duration_options: [10, 15],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: { duration: 10, aspect_ratio: "16:9", resolution: "2k", audio: true },
    },
  },
};

const COMFYUI_MINIMAX_H3_9REF_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_video", "reference_videos", "reference_audio", "reference_audios", "reference_mode", "seed"],
  aspect_ratio_options: ["16:9", "9:16", "1:1"],
  resolution_options: ["480p", "768p"],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  supports_duration: true,
  supports_quality: true,
  quality_options: ["极速", "官方8步", "音画分采8步", "均衡二采", "高质二采"],
  defaults: {
    duration: 3,
    aspect_ratio: "16:9",
    resolution: "480p",
    quality: "极速",
    input_reference_min: 0,
    input_reference_max: 9,
  },
  models: {
    "minimax-h3-t2v-ref2v-turbo-local": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_video", "reference_videos", "reference_audio", "reference_audios", "reference_mode", "seed"],
      aspect_ratio_options: ["16:9", "9:16", "1:1"],
      resolution_options: ["480p", "768p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      supports_quality: true,
      quality_options: ["极速", "官方8步", "音画分采8步", "均衡二采", "高质二采"],
      defaults: { duration: 3, aspect_ratio: "16:9", resolution: "480p", quality: "极速" },
    },
    "minimax-h3-director-local": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_video", "reference_videos", "reference_audio", "reference_audios", "reference_mode", "seed"],
      aspect_ratio_options: ["16:9", "9:16", "1:1"],
      resolution_options: ["480p", "768p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      supports_quality: true,
      quality_options: ["极速", "均衡二采", "高质二采"],
      defaults: { duration: 30, aspect_ratio: "9:16", resolution: "480p", quality: "极速", input_reference_min: 0, input_reference_max: 9 },
    },
    "minimax-h3-u09-redraw-dual-fast-local": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_video", "reference_videos", "reference_audio", "reference_audios", "reference_mode", "seed"],
      aspect_ratio_options: ["16:9", "9:16", "1:1"],
      resolution_options: ["480p", "768p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      supports_quality: true,
      quality_options: ["平衡 8+3步", "精细 12+4步"],
      defaults: { duration: 5, aspect_ratio: "16:9", resolution: "768p", quality: "平衡 8+3步", input_reference_min: 0, input_reference_max: 9 },
    },
    "minimax-h3-u09-no-codec-dual-upscale-local": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_video", "reference_videos", "reference_audio", "reference_audios", "reference_mode", "seed"],
      aspect_ratio_options: ["16:9", "9:16", "1:1"],
      resolution_options: ["480p", "768p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      supports_quality: true,
      quality_options: ["原生 20+3步", "精细 24+4步"],
      defaults: { duration: 5, aspect_ratio: "16:9", resolution: "768p", quality: "原生 20+3步", input_reference_min: 0, input_reference_max: 9 },
    },
    "minimax-h3-drama-workbench-local": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_video", "reference_videos", "reference_audio", "reference_audios", "reference_mode", "seed"],
      aspect_ratio_options: ["16:9", "9:16", "1:1"],
      resolution_options: ["480p", "768p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      supports_quality: true,
      quality_options: ["极速", "均衡二采", "高质二采"],
      defaults: { duration: 30, aspect_ratio: "9:16", resolution: "480p", quality: "极速", input_reference_min: 0, input_reference_max: 9 },
    },
  },
  vendor_models: [
    { modelName: "minimax-h3-t2v-ref2v-turbo-local", name: "MiniMax H3 · 本地原生/参考生成", type: "video" },
    { modelName: "minimax-h3-director-local", name: "MiniMax H3 · 导演台连续生成", type: "video" },
    { modelName: "minimax-h3-u09-redraw-dual-fast-local", name: "MiniMax H3 · U09 二采重绘双模型极速版", type: "video" },
    { modelName: "minimax-h3-u09-no-codec-dual-upscale-local", name: "MiniMax H3 · U09 无编解码二采放大", type: "video" },
    { modelName: "minimax-h3-drama-workbench-local", name: "MiniMax H3 · 短剧工作台", type: "video" },
  ],
};

const COMFYUI_LTX25_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_mode", "seed"],
  aspect_ratio_options: ["16:9", "9:16", "1:1"],
  resolution_options: ["480p", "720p"],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  supports_duration: true,
  supports_quality: true,
  quality_options: ["极速", "标准", "高质量"],
  defaults: { duration: 5, aspect_ratio: "16:9", resolution: "480p", quality: "标准", input_reference_min: 0, input_reference_max: 6 },
  models: {
    "ltx-2.5-distilled-av-local": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "quality", "reference_images", "reference_mode", "seed"],
      aspect_ratio_options: ["16:9", "9:16", "1:1"],
      resolution_options: ["480p", "720p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      supports_quality: true,
      quality_options: ["极速", "标准", "高质量"],
      defaults: { duration: 5, aspect_ratio: "16:9", resolution: "480p", quality: "标准", input_reference_min: 0, input_reference_max: 6 },
    },
  },
  vendor_models: [{ modelName: "ltx-2.5-distilled-av-local", name: "LTX-2.5 22B Distilled · 本地音视频", type: "video" }],
};

const COMFYUI_WAN_ANIMATE2_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "reference_images", "reference_video", "reference_mode", "seed"],
  aspect_ratio_options: ["16:9", "9:16", "1:1"],
  resolution_options: ["480p"],
  duration_options: [1, 2, 3, 4, 5],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  supports_duration: true,
  defaults: { duration: 3, aspect_ratio: "9:16", resolution: "480p" },
  models: {
    "wan-animate-2-motion-local": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "reference_images", "reference_video", "reference_mode", "seed"],
      aspect_ratio_options: ["16:9", "9:16", "1:1"],
      resolution_options: ["480p"],
      duration_options: [1, 2, 3, 4, 5],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: { duration: 3, aspect_ratio: "9:16", resolution: "480p" },
    },
  },
  vendor_models: [{ modelName: "wan-animate-2-motion-local", name: "动作复刻 · Wan Animate 2（本地 6-Step）", type: "video" }],
};

const MANJU_GROK_TEXT_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution"],
  aspect_ratio_options: ["16:9", "9:16"],
  resolution_options: ["720p"],
  duration_options: [6, 10],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  supports_duration: true,
  defaults: { duration: 6, aspect_ratio: "16:9", resolution: "720p" },
  models: {
    "grok-imagine-video": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution"],
      aspect_ratio_options: ["16:9", "9:16"],
      resolution_options: ["720p"],
      duration_options: [6, 10],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: { duration: 6, aspect_ratio: "16:9", resolution: "720p" },
    },
  },
};

const MANJU_GROK_15_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "input_reference"],
  aspect_ratio_options: ["16:9", "9:16"],
  resolution_options: ["720p"],
  duration_options: [6, 10, 15],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  supports_duration: true,
  defaults: { duration: 10, aspect_ratio: "16:9", resolution: "720p" },
  models: {
    "grok-imagine-video-1.5-fast": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "input_reference"],
      aspect_ratio_options: ["16:9", "9:16"],
      resolution_options: ["720p"],
      duration_options: [6, 10, 15],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: {
        duration: 10,
        aspect_ratio: "16:9",
        resolution: "720p",
        input_reference_min: 1,
        input_reference_max: 7,
      },
    },
    "grok-imagine-video-1.5-preview": {
      allowed_parameters: ["model", "prompt", "duration", "aspect_ratio", "resolution", "input_reference"],
      aspect_ratio_options: ["16:9", "9:16"],
      resolution_options: ["720p"],
      duration_options: [10, 15],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: {
        duration: 10,
        aspect_ratio: "16:9",
        resolution: "720p",
        input_reference_min: 1,
        input_reference_max: 1,
      },
    },
  },
};

const HOPBASE_WAN3_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["resolution", "duration", "ratio", "audio", "prompt_extend", "watermark", "seed"],
  resolution_options: ["480P", "720P", "1080P"],
  aspect_ratio_options: ["16:9", "4:3", "1:1", "3:4", "9:16"],
  supports_resolution: true,
  supports_aspect_ratio: true,
  supports_auto_aspect: true,
  supports_duration: true,
  defaults: { resolution: "1080P", duration: 5, aspect_ratio: "16:9", audio: true },
};

const HOPBASE_SEEDANCE_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: [
    "model", "content", "duration", "resolution", "ratio", "generate_audio",
    "watermark", "return_last_frame", "seed",
  ],
  aspect_ratio_options: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"],
  resolution_options: ["480p", "720p"],
  supports_aspect_ratio: true,
  supports_auto_aspect: true,
  supports_resolution: true,
  supports_duration: true,
  defaults: { duration: 5, aspect_ratio: "16:9", resolution: "720p", generate_audio: true, watermark: false },
  models: {
    "dreamina-seedance-2-5-260628": {
      resolution_options: ["480p", "720p", "1080p"],
      supports_aspect_ratio: true,
      supports_auto_aspect: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: { duration: 5, aspect_ratio: "16:9", resolution: "720p", return_last_frame: true },
    },
    "doubao-seedance-2-5-260628-a": {
      resolution_options: ["480p", "720p", "1080p"],
      defaults: { duration: 5, aspect_ratio: "16:9", resolution: "720p", return_last_frame: true },
    },
    "doubao-seedance-2-0-260128-a": {
      resolution_options: ["480p", "720p", "1080p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: { duration: 5, aspect_ratio: "16:9", resolution: "720p" },
    },
    "dreamina-seedance-2-0-hc": { resolution_options: ["480p", "720p", "1080p", "4k"] },
    "dreamina-seedance-2-0-ep": { resolution_options: ["480p", "720p", "1080p", "4k"] },
    "dreamina-seedance-2-0-260128": { resolution_options: ["480p", "720p", "1080p", "4k"] },
    "dreamina-seedance-2-0-fast-hc": { resolution_options: ["480p", "720p"] },
    "dreamina-seedance-2-0-fast-ep": { resolution_options: ["480p", "720p"] },
    "dreamina-seedance-2-0-fast-260128": { resolution_options: ["480p", "720p"] },
    "dreamina-seedance-2-0-mini-hc": { resolution_options: ["480p", "720p"] },
    "dreamina-seedance-2-0-mini-ep": { resolution_options: ["480p", "720p"] },
    "dreamina-seedance-2-0-mini-260615": { resolution_options: ["480p", "720p"] },
  },
};

const HOPBASE_MINIMAX_H3_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: ["model", "content", "resolution", "duration", "ratio", "aigc_watermark"],
  aspect_ratio_options: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"],
  resolution_options: ["768P", "2K"],
  duration_options: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  supports_aspect_ratio: true,
  supports_auto_aspect: true,
  supports_resolution: true,
  supports_duration: true,
  defaults: { duration: 4, aspect_ratio: "16:9", resolution: "768P", aigc_watermark: false },
  models: {
    "MiniMax-H3": {
      resolution_options: ["768P", "2K"],
      duration_options: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      defaults: { duration: 4, aspect_ratio: "16:9", resolution: "768P", input_reference_min: 0, input_reference_max: 9 },
    },
    "MiniMax-H3-Max": {
      resolution_options: ["480P", "768P"],
      duration_options: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      defaults: { duration: 5, aspect_ratio: "16:9", resolution: "768P", input_reference_min: 0, input_reference_max: 2 },
    },
    "MiniMax-H3-SelfHosted": {
      resolution_options: ["480P", "768P", "1080P", "2K", "4K"],
      duration_options: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      defaults: { duration: 4, aspect_ratio: "16:9", resolution: "768P", input_reference_min: 0, input_reference_max: 9 },
    },
  },
  vendor_models: [
    { modelName: "MiniMax-H3", name: "MiniMax H3 官方直连", type: "video" },
    { modelName: "MiniMax-H3-Max", name: "MiniMax H3 Max 快速版", type: "video" },
    { modelName: "MiniMax-H3-SelfHosted", name: "MiniMax H3 自部署版", type: "video" },
  ],
};

const CTYUN_CDANCE_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: [
    "model", "content", "duration", "resolution", "ratio", "generate_audio",
    "watermark", "return_last_frame", "seed",
  ],
  aspect_ratio_options: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"],
  resolution_options: ["480p", "720p", "1080p", "4k"],
  supports_aspect_ratio: true,
  supports_auto_aspect: true,
  supports_resolution: true,
  supports_duration: true,
  defaults: { duration: 5, aspect_ratio: "16:9", resolution: "720p", generate_audio: true, watermark: false },
  models: {
    "cdance2.0-0807": { resolution_options: ["480p", "720p", "1080p", "4k"] },
    "cdance2.0-fast-0807": { resolution_options: ["480p", "720p"] },
    "cdance2.0-mini-0807": { resolution_options: ["480p", "720p"] },
    "cdance2.5-0807": { resolution_options: ["480p", "720p", "1080p"] },
    "cdance2.0-0813": { resolution_options: ["480p", "720p", "1080p"] },
  },
};

// HopBase exposes Grok Imagine Video 1.5 through its unified asynchronous
// video gateway. Keep the Grok capability limits and its model-specific
// content/aspect_ratio request contract separate from the Seedance models.
const HOPBASE_GROK_15_VIDEO_SCHEMA: ModelParameterSchema = {
  allowed_parameters: [
    "model", "content", "duration", "aspect_ratio", "resolution", "generate_audio",
  ],
  aspect_ratio_options: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"],
  resolution_options: ["480p", "720p", "1080p"],
  supports_aspect_ratio: true,
  supports_auto_aspect: false,
  supports_resolution: true,
  supports_duration: true,
  defaults: { duration: 10, aspect_ratio: "16:9", resolution: "720p", generate_audio: true },
  models: {
    "grok-imagine-video-1.5": {
      allowed_parameters: [
        "model", "content", "duration", "aspect_ratio", "resolution", "generate_audio",
      ],
      aspect_ratio_options: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"],
      resolution_options: ["480p", "720p", "1080p"],
      supports_aspect_ratio: true,
      supports_resolution: true,
      supports_duration: true,
      defaults: { duration: 10, aspect_ratio: "16:9", resolution: "720p", generate_audio: true },
    },
  },
};

export const VENDOR_TEMPLATES: Record<ServiceType, VendorTemplate[]> = {
  text: [
    {
      vendor: "NewAPI",
      label: "NewAPI / 第三方中转站",
      baseURL: "https://example-newapi.com/v1",
      apiSpec: "openai",
      protocol: "newapi",
      models: ["gpt-4o-mini", "deepseek-chat", "qwen-plus"],
    },
    // 国际
    {
      vendor: "OpenAI",
      label: "OpenAI GPT",
      baseURL: "https://api.openai.com/v1",
      apiSpec: "openai",
      models: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o1-preview", "o1-mini"],
    },
    {
      vendor: "Anthropic",
      label: "Anthropic Claude",
      baseURL: "https://api.anthropic.com",
      apiSpec: "custom",
      models: [
        "claude-3-5-sonnet-20241022",
        "claude-3-5-haiku-20241022",
        "claude-3-opus-20240229",
      ],
    },
    {
      vendor: "Google",
      label: "Google Gemini",
      baseURL: "https://generativelanguage.googleapis.com/v1beta",
      apiSpec: "custom",
      models: ["gemini-2.0-flash-exp", "gemini-1.5-pro", "gemini-1.5-flash"],
    },
    {
      vendor: "xAI",
      label: "xAI Grok",
      baseURL: "https://api.x.ai/v1",
      apiSpec: "openai",
      models: ["grok-2-1212", "grok-2-vision-1212"],
    },
    {
      vendor: "DeepSeek",
      label: "DeepSeek",
      baseURL: "https://api.deepseek.com/v1",
      apiSpec: "openai",
      models: ["deepseek-chat", "deepseek-reasoner"],
    },
    // 国内
    {
      vendor: "Volcengine",
      label: "火山引擎 · 豆包 Doubao",
      baseURL: "https://ark.cn-beijing.volces.com/api/v3",
      apiSpec: "ark",
      models: [
        "doubao-1-5-pro-32k",
        "doubao-1-5-pro-256k",
        "doubao-1-5-lite-32k",
        "doubao-vision-pro-32k",
      ],
    },
    {
      vendor: "Alibaba",
      label: "阿里云 · 通义千问 Qwen",
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiSpec: "openai",
      models: [
        // Qwen3.7 旗舰(混合思考模型)：后端对 qwen3.7-* 默认关思考走快速指令模式，
        // 见 backend applyQwenThinkingDefaults。
        "qwen3.7-max",
        "qwen3.7-plus",
        "qwen-max",
        "qwen-plus",
        "qwen-turbo",
        "qwen-vl-max",
        "qwen-vl-plus",
      ],
    },
    {
      vendor: "Baidu",
      label: "百度 · 文心 ERNIE",
      baseURL: "https://qianfan.baidubce.com/v2",
      apiSpec: "openai",
      models: ["ernie-4.0-turbo-8k", "ernie-3.5-8k", "ernie-speed-128k"],
    },
    {
      vendor: "Zhipu",
      label: "智谱 · GLM-4",
      baseURL: "https://open.bigmodel.cn/api/paas/v4",
      apiSpec: "openai",
      models: ["glm-4-plus", "glm-4-air", "glm-4-flash", "glm-4v-plus"],
    },
    {
      vendor: "Tencent",
      label: "腾讯 · 混元 Hunyuan",
      baseURL: "https://api.hunyuan.cloud.tencent.com/v1",
      apiSpec: "openai",
      models: [
        "hunyuan-turbo",
        "hunyuan-pro",
        "hunyuan-standard",
        "hunyuan-vision",
      ],
    },
    {
      vendor: "Moonshot",
      label: "Moonshot · Kimi",
      baseURL: "https://api.moonshot.cn/v1",
      apiSpec: "openai",
      models: ["moonshot-v1-128k", "moonshot-v1-32k", "moonshot-v1-8k"],
    },
    {
      vendor: "MiniMax",
      label: "MiniMax · abab",
      baseURL: "https://api.minimax.chat/v1",
      apiSpec: "openai",
      models: ["abab6.5s-chat", "abab6.5-chat", "MiniMax-Text-01"],
    },
    {
      vendor: "StepFun",
      label: "阶跃 · Step",
      baseURL: "https://api.stepfun.com/v1",
      apiSpec: "openai",
      models: ["step-2-16k", "step-1-256k", "step-1-flash"],
    },
  ],
  image: [
    {
      vendor: "HopBase",
      label: "HopBase · Midjourney V8.2（每次固定 4 张）",
      baseURL: "https://api.hop-base.com",
      apiSpec: "custom",
      protocol: "native",
      models: ["midjourney-v8-2"],
      submitEndpoint: "/v1/images/generations",
      queryEndpoint: "/v1/video/tasks/{taskId}",
      iconKey: "midjourney",
      parameterSchema: {
        allowed_parameters: ["model", "prompt", "images", "n"],
        resolution_options: ["1K", "2K"],
        aspect_ratio_options: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"],
        supports_resolution: true,
        supports_aspect_ratio: true,
        supports_auto_aspect: false,
        supports_quality: false,
        supports_output_format: false,
        defaults: { n: 4, resolution: "1K", aspect_ratio: "1:1" },
        vendor_models: [{ modelName: "midjourney-v8-2", name: "Midjourney V8.2", type: "image" }],
      },
    },
    {
      vendor: "ManjuAPI",
      label: "ManjuAPI / Chat 图片生成",
      baseURL: "https://manjuapi.com",
      apiSpec: "custom",
      protocol: "openai_compatible",
      models: [
        "GPT Image 2",
        "gemini-2.5-flash-image",
        "gemini-3.0-pro-image",
        "gemini-3.0-pro-image 4K",
        "Nano Banana 2",
        "Nano Banana 2 4K",
      ],
      submitEndpoint: "/v1/chat/completions",
      parameterSchema: MANJU_CHAT_IMAGE_SCHEMA,
    },
    {
      vendor: "ManjuAPI",
      label: "Apifox NewAPI 图像中转",
      baseURL: "https://manjuapi.com",
      apiSpec: "openai",
      protocol: "newapi",
      models: [
        "gpt-image-2",
        "gemini-2.5-flash-image",
        "gemini-3.0-pro-image",
        "gemini-3.0-pro-image 4K",
        "Nano Banana 2",
        "Nano Banana 2 4K",
      ],
      parameterSchema: APIFOX_IMAGE_RELAY_SCHEMA,
    },
    {
      vendor: "NewAPI",
      label: "NewAPI / OpenAI-compatible 生图中转",
      baseURL: "https://example-newapi.com/v1",
      apiSpec: "openai",
      protocol: "newapi",
      models: ["gpt-image-1", "gpt-image-2"],
      parameterSchema: GPT_IMAGE_SCHEMA,
    },
    {
      // apimart 中转站：全系图像模型均走 POST /v1/images/generations
      // (size=比例 + resolution 档位 + image_urls 图生图 + task_id 轮询)。后端按
      // base_url 含 "apimart" 嗅探到 generateImageApimart，提交/查询端点固定，
      // 无需在此填 submit/query。参数面板走 model-templates.ts 的模型模板。
      // model id 照抄 apimart 文档(docs.apimart.ai)请求体的 model 字段。
      // 说明：
      //  - gpt-image-1(.5)-official 是权限受限的 -official 变体，需 key 有对应授权，否则 403；
      //  - midjourney 走独立提交端点 /midjourney/generations(后端 generateImageMidjourneyApimart)，
      //    MJ 参数如 --ar 由参数面板映射进 prompt；返回 2x2 拼图(upscale 为后续动作)。
      vendor: "apimart",
      label: "apimart · 全系生图 (GPT-Image / Gemini / Seedream / Qwen …)",
      baseURL: "https://api.apimart.ai/v1",
      apiSpec: "openai",
      // 网关侧下载参考图(image_urls)，必须公网 http(s) URL 或 data URI。
      // 标记后前端 normalizeReferenceMediaForProvider 会把本地路径拼成完整 URL
      // 并过滤掉非公网地址，避免后端 generateImageApimart 报 INVALID_INPUT。
      parameterSchema: { reference_request_format: "chat_completions_image" },
      models: [
        "gpt-image-2",
        "gpt-image-1.5-official",
        "gpt-image-1-official",
        "gemini-3.1-flash-image-preview",
        "gemini-3-pro-image-preview",
        "gemini-2.5-flash-image-preview",
        "imagen-4.0-apimart",
        "grok-imagine-1.5-apimart",
        "midjourney",
        "qwen-image-2.0",
        "doubao-seedance-4-5",
        "doubao-seedance-4-0",
        "doubao-seedream-5-0-lite",
        "wan2.7-image-pro",
        "z-image-turbo",
      ],
    },
    // 中转 / Relay
    {
      vendor: "RelayBases",
      label: "RelayBases · gpt-image-2",
      baseURL: "https://image-2.relaybases.com",
      apiSpec: "openai",
      models: ["gpt-image-2"],
      parameterSchema: GPT_IMAGE_SCHEMA,
    },
    // 国际
    {
      vendor: "OpenAI",
      label: "OpenAI DALL·E / gpt-image",
      baseURL: "https://api.openai.com/v1",
      apiSpec: "openai",
      models: ["dall-e-3", "dall-e-2", "gpt-image-1"],
      parameterSchema: OPENAI_IMAGE_SCHEMA,
    },
    {
      vendor: "Stability",
      label: "Stability AI",
      baseURL: "https://api.stability.ai/v2beta",
      apiSpec: "custom",
      models: [
        "sd3-large",
        "sd3-medium",
        "stable-image-ultra",
        "stable-image-core",
      ],
    },
    {
      vendor: "Google",
      label: "Google Imagen",
      baseURL: "https://generativelanguage.googleapis.com/v1beta",
      apiSpec: "custom",
      models: ["imagen-3.0-generate-002", "imagen-3.0-fast-generate-001"],
    },
    {
      vendor: "BFL",
      label: "Black Forest Labs FLUX",
      baseURL: "https://api.bfl.ml/v1",
      apiSpec: "custom",
      models: ["flux-pro-1.1", "flux-pro", "flux-dev", "flux-schnell"],
    },
    {
      vendor: "Recraft",
      label: "Recraft",
      baseURL: "https://external.api.recraft.ai/v1",
      apiSpec: "openai",
      models: ["recraft-v3", "recraft-v3-svg", "recraftv2"],
    },
    {
      vendor: "Ideogram",
      label: "Ideogram",
      baseURL: "https://api.ideogram.ai",
      apiSpec: "custom",
      models: ["V_2", "V_2_TURBO", "V_1"],
    },
    // 国内
    {
      vendor: "Volcengine",
      label: "火山引擎 · 即梦 Seedream",
      baseURL: "https://ark.cn-beijing.volces.com/api/v3",
      apiSpec: "ark",
      models: [
        "doubao-seedream-3-0-t2i-250415",
        "doubao-seedream-2-0-t2i-241218",
      ],
    },
    {
      vendor: "CTYun",
      label: "天翼云 · 边缘 AI 网关 Seedream",
      baseURL: "https://ai.ctaigw.cn/v1",
      apiSpec: "ark",
      protocol: "native",
      models: ["Doubao-Seedream-5.0-lite"],
      iconKey: "doubao",
      parameterSchema: {
        allowed_parameters: ["model", "prompt", "size", "resolution", "watermark"],
        resolution_options: ["1k", "2k", "4k"],
        aspect_ratio_options: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"],
        supports_resolution: true,
        supports_aspect_ratio: true,
        supports_auto_aspect: true,
        defaults: { resolution: "2k", aspect_ratio: "1:1", watermark: false },
      },
    },
    {
      vendor: "Alibaba",
      label: "阿里云 · 通义万相 Wanx",
      baseURL: "https://dashscope.aliyuncs.com/api/v1",
      apiSpec: "custom",
      models: ["wanx2.1-t2i-turbo", "wanx2.1-t2i-plus", "wanx-v1"],
      submitEndpoint: "/services/aigc/text2image/image-synthesis",
      queryEndpoint: "/tasks/{taskId}",
    },
    {
      vendor: "Baidu",
      label: "百度 · 文心一格 ERNIE-ViLG",
      baseURL: "https://qianfan.baidubce.com/v2",
      apiSpec: "custom",
      models: ["ernie-vilg-v2", "ernie-irag-1.0"],
    },
    {
      vendor: "Zhipu",
      label: "智谱 · CogView",
      baseURL: "https://open.bigmodel.cn/api/paas/v4",
      apiSpec: "openai",
      models: ["cogview-3-plus", "cogview-3", "cogview-3-flash"],
    },
    {
      vendor: "Tencent",
      label: "腾讯 · 混元生图 Hunyuan-DiT",
      baseURL: "https://hunyuan.tencentcloudapi.com",
      apiSpec: "custom",
      models: ["hunyuan-dit", "hunyuan-dit-distilled"],
    },
    {
      vendor: "Kling",
      label: "可灵 · Kling 图像",
      baseURL: "https://api.klingai.com",
      apiSpec: "custom",
      models: ["kling-image-v1", "kling-image-v1-5"],
    },
  ],
  video: [
    {
      vendor: "ComfyUI",
      label: "ComfyUI · LTX-2.5 本地文生/多图参考",
      baseURL: "http://127.0.0.1:8188",
      apiSpec: "custom",
      protocol: "native",
      models: ["ltx-2.5-distilled-av-local"],
      submitEndpoint: "/prompt",
      queryEndpoint: "/history/{taskId}",
      parameterSchema: COMFYUI_LTX25_SCHEMA,
      iconKey: "comfyui",
    },
    {
      vendor: "ComfyUI",
      label: "ComfyUI · Wan Animate 2 本地动作复刻",
      baseURL: "http://127.0.0.1:8188",
      apiSpec: "custom",
      protocol: "native",
      models: ["wan-animate-2-motion-local"],
      submitEndpoint: "/prompt",
      queryEndpoint: "/history/{taskId}",
      parameterSchema: COMFYUI_WAN_ANIMATE2_SCHEMA,
      iconKey: "comfyui",
    },
    {
      vendor: "ComfyUI",
      label: "ComfyUI · MiniMax H3 双时钟 / 导演台 / 二采",
      baseURL: "http://127.0.0.1:8188",
      apiSpec: "custom",
      protocol: "native",
      models: [
        "minimax-h3-t2v-ref2v-turbo-local",
        "minimax-h3-director-local",
        "minimax-h3-u09-redraw-dual-fast-local",
        "minimax-h3-u09-no-codec-dual-upscale-local",
        "minimax-h3-drama-workbench-local",
      ],
      submitEndpoint: "/prompt",
      queryEndpoint: "/history/{taskId}",
      parameterSchema: COMFYUI_MINIMAX_H3_9REF_SCHEMA,
      iconKey: "minimax",
    },
    {
      vendor: "HopBase",
      label: "HopBase · Seedance 2.5 / 2.0",
      baseURL: "https://api.hop-base.com",
      apiSpec: "custom",
      protocol: "native",
      models: [
        "dreamina-seedance-2-5-260628",
        "doubao-seedance-2-5-260628-a",
        "doubao-seedance-2-0-260128-a",
        "dreamina-seedance-2-0-hc",
        "dreamina-seedance-2-0-ep",
        "dreamina-seedance-2-0-260128",
        "dreamina-seedance-2-0-fast-hc",
        "dreamina-seedance-2-0-fast-ep",
        "dreamina-seedance-2-0-fast-260128",
        "dreamina-seedance-2-0-mini-hc",
        "dreamina-seedance-2-0-mini-ep",
        "dreamina-seedance-2-0-mini-260615",
      ],
      submitEndpoint: "/v1/video/generate",
      queryEndpoint: "/v1/video/tasks/{taskId}",
      parameterSchema: HOPBASE_SEEDANCE_VIDEO_SCHEMA,
      iconKey: "doubao",
    },
    {
      vendor: "HopBase",
      label: "HopBase · MiniMax 海螺 H3",
      baseURL: "https://api.hop-base.com",
      apiSpec: "custom",
      protocol: "native",
      models: ["MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-SelfHosted"],
      submitEndpoint: "/v1/video/generate",
      queryEndpoint: "/v1/video/tasks/{taskId}",
      parameterSchema: HOPBASE_MINIMAX_H3_VIDEO_SCHEMA,
      iconKey: "minimax",
    },
    {
      vendor: "HopBase",
      label: "HopBase · Grok Imagine Video 1.5",
      baseURL: "https://api.hop-base.com",
      apiSpec: "custom",
      protocol: "native",
      models: ["grok-imagine-video-1.5"],
      submitEndpoint: "/v1/video/generate",
      queryEndpoint: "/v1/video/tasks/{taskId}",
      parameterSchema: HOPBASE_GROK_15_VIDEO_SCHEMA,
      iconKey: "grok",
    },
    {
      vendor: "HopBase",
      label: "HopBase · 万相 3.0（官方直连）",
      baseURL: "https://api.hop-base.com",
      apiSpec: "custom",
      protocol: "native",
      models: ["wan3.0-video"],
      submitEndpoint: "/api/v1/services/aigc/video-generation/video-synthesis",
      queryEndpoint: "/api/v1/tasks/{taskId}",
      parameterSchema: HOPBASE_WAN3_VIDEO_SCHEMA,
      iconKey: "qwen",
    },
    {
      vendor: "ManjuAPI",
      label: "ManjuAPI / MiniMax H3 视频",
      baseURL: "https://manjuapi.com",
      apiSpec: "custom",
      protocol: "openai_compatible",
      models: ["MiniMax H3"],
      submitEndpoint: "/v1/videos",
      queryEndpoint: "/v1/videos/{taskId}",
      parameterSchema: MANJU_MINIMAX_H3_VIDEO_SCHEMA,
    },
    {
      vendor: "ManjuAPI",
      label: "ManjuAPI / Grok Imagine 文生视频",
      baseURL: "https://manjuapi.com",
      apiSpec: "custom",
      protocol: "openai_compatible",
      models: ["grok-imagine-video"],
      submitEndpoint: "/v1/chat/completions",
      queryEndpoint: "/v1/videos/{taskId}",
      parameterSchema: MANJU_GROK_TEXT_VIDEO_SCHEMA,
    },
    {
      vendor: "ManjuAPI",
      label: "ManjuAPI / Grok Imagine 1.5 视频",
      baseURL: "https://manjuapi.com",
      apiSpec: "custom",
      protocol: "openai_compatible",
      models: ["grok-imagine-video-1.5-fast", "grok-imagine-video-1.5-preview"],
      submitEndpoint: "/v1/videos",
      queryEndpoint: "/v1/videos/{taskId}",
      parameterSchema: MANJU_GROK_15_VIDEO_SCHEMA,
    },
    {
      vendor: "NewAPI",
      label: "NewAPI / 视频中转站",
      baseURL: "https://example-newapi.com/v1",
      apiSpec: "custom",
      protocol: "newapi",
      models: ["sora-2", "sora-v3-pro"],
      submitEndpoint: "/v1/videos",
      queryEndpoint: "/v1/videos/{taskId}",
    },
    {
      // apimart 中转站视频：全系走 POST /v1/videos/generations
      // (model + prompt + duration + aspect_ratio + resolution + image_urls 首帧/参考图)
      // → data[0].task_id → GET /tasks/{task_id} 轮询，结果 data.result.videos[].url。
      // 后端按 base_url 含 "apimart" 嗅探到 generateVideoApimart，提交/查询端点固定。
      // model id 照抄 apimart 文档(docs.apimart.ai)。-ext 权限变体未纳入(需额外授权，
      // 同图像 -official/-ext 的 403 风险)。
      vendor: "apimart",
      label: "apimart · 全系视频 (Sora / Veo / Kling / Seedance / Wan …)",
      baseURL: "https://api.apimart.ai/v1",
      apiSpec: "openai",
      models: [
        "sora-2",
        "sora-2-pro",
        "veo3.1-fast",
        "veo3.1-quality",
        "veo3.1-lite",
        "kling-v3",
        "kling-v3-omni",
        "kling-v2-6",
        "kling-3.0-turbo",
        "kling-video-o1",
        "doubao-seedance-2.0",
        "doubao-seedance-2.0-fast",
        "doubao-seedance-2.0-mini",
        "doubao-seedance-1-5-pro",
        "MiniMax-Hailuo-2.3",
        "MiniMax-Hailuo-2.3-Fast",
        "MiniMax-Hailuo-02",
        "wan2.7",
        "wan2.7-r2v",
        "wan2.6",
        "wan2.5-preview",
        "viduq3",
        "viduq3-mix",
        "viduq3-pro",
        "viduq3-turbo",
        "pixverse-v6",
        "grok-imagine-1.5-video-apimart",
        "gemini-omni-flash-preview",
        "Omni-Flash-Ext",
        "skyreels-v4-fast",
        "skyreels-v4-std",
        "happyhorse-1.0",
        "happyhorse-1.1",
      ],
    },
    // 国际
    {
      vendor: "OpenAI",
      label: "OpenAI Sora",
      baseURL: "https://api.openai.com/v1",
      apiSpec: "openai",
      models: ["sora-2", "sora-1"],
    },
    {
      vendor: "Niuma",
      label: "Niuma 中转 (Sora)",
      baseURL: "https://niuma.me/v1",
      apiSpec: "custom",
      models: ["sora-v3-pro", "sora-v3-fast", "sora-2"],
      submitEndpoint: "/v1/videos",
      queryEndpoint: "/v1/videos/{taskId}",
    },
    {
      vendor: "Google",
      label: "Google Veo",
      baseURL: "https://generativelanguage.googleapis.com/v1beta",
      apiSpec: "custom",
      models: ["veo-2.0-generate-001"],
    },
    {
      vendor: "Runway",
      label: "Runway Gen-3",
      baseURL: "https://api.dev.runwayml.com/v1",
      apiSpec: "custom",
      models: ["gen3a_turbo", "gen3a"],
      submitEndpoint: "/image_to_video",
      queryEndpoint: "/tasks/{taskId}",
    },
    {
      vendor: "Luma",
      label: "Luma Dream Machine",
      baseURL: "https://api.lumalabs.ai/dream-machine/v1",
      apiSpec: "custom",
      models: ["ray-2", "ray-1-6", "ray-flash-2"],
      submitEndpoint: "/generations",
      queryEndpoint: "/generations/{taskId}",
    },
    {
      vendor: "Pika",
      label: "Pika Labs",
      baseURL: "https://api.pikapikapika.io/web",
      apiSpec: "custom",
      models: ["pika-2.0", "pika-1.5"],
    },
    // 国内
    {
      vendor: "Volcengine",
      label: "火山引擎 · 即梦 Seedance",
      baseURL: "https://ark.cn-beijing.volces.com/api/v3",
      apiSpec: "ark",
      models: [
        // 官方 2.5：30 秒、多模态参考、音画同生、MP4 / MOV 输出。
        "doubao-seedance-2-5-260628",
        "doubao-seedance-2-0-260128",
        "doubao-seedance-2-0-fast-260128",
        "doubao-seedance-1-5-pro-251215",
        "doubao-seedance-1-0-pro-250528",
        "doubao-seedance-1-0-pro-fast-251015",
        "doubao-seedance-1-0-lite-t2v-250428",
        "doubao-seedance-1-0-lite-i2v-250428",
      ],
    },
    {
      vendor: "CTYun",
      label: "天翼云 · 边缘 AI 网关 Cdance",
      baseURL: "https://ai.ctaigw.cn/v1",
      apiSpec: "ark",
      protocol: "native",
      models: [
        "cdance2.0-0807",
        "cdance2.0-fast-0807",
        "cdance2.0-mini-0807",
        "cdance2.5-0807",
        "cdance2.0-0813",
      ],
      iconKey: "doubao",
      parameterSchema: CTYUN_CDANCE_VIDEO_SCHEMA,
    },
    {
      // NoToken(notoken.pro)—— Ark 兼容的 Seedance 2.0 中转站。任务式接口
      // /api/v3/contents/generations/tasks 与官方一致,直接复用内置 ark 适配器。
      vendor: "Volcengine",
      label: "NoToken · Seedance 2.0",
      baseURL: "https://notoken.pro/api/v3",
      apiSpec: "ark",
      models: ["seedance-2.0"],
    },
    {
      // DMXAPI(dmxapi.cn)—— OpenAI-Responses 风格的 Seedance 2.0 中转,非 Ark
      // 原生:提交/轮询都 POST /v1/responses(轮询用 model=seedance-2-0-get),
      // 结果嵌在 output[0].content[0].text 的 JSON 字符串里。由内置 dmxapi 适配器
      // 处理。vendor 用 DMXAPI(避开 Ark 嗅探器)。
      vendor: "DMXAPI",
      label: "DMXAPI · Seedance 2.0",
      baseURL: "https://www.dmxapi.cn/v1",
      apiSpec: "dmxapi",
      models: ["doubao-seedance-2-0-260128"],
      iconKey: "doubao",
    },
    {
      vendor: "Alibaba",
      label: "阿里云 · 通义万相视频",
      baseURL: "https://dashscope.aliyuncs.com/api/v1",
      apiSpec: "dashscope",
      models: [
        "wanx2.1-t2v-turbo",
        "wanx2.1-t2v-plus",
        "wanx2.1-i2v-turbo",
        "wanx2.1-i2v-plus",
      ],
      submitEndpoint: "/services/aigc/video-generation/video-synthesis",
      queryEndpoint: "/tasks/{taskId}",
    },
    {
      vendor: "Alibaba",
      label: "阿里云 · HappyHorse 快乐马（文/图/参/编）",
      baseURL: "https://dashscope.aliyuncs.com/api/v1",
      apiSpec: "dashscope",
      models: [
        "happyhorse-1.1-t2v",
        "happyhorse-1.0-t2v",
        "happyhorse-1.1-i2v",
        "happyhorse-1.0-i2v",
        "happyhorse-1.1-r2v",
        "happyhorse-1.0-r2v",
        "happyhorse-1.0-video-edit",
      ],
      submitEndpoint: "/services/aigc/video-generation/video-synthesis",
      queryEndpoint: "/tasks/{taskId}",
      parameterSchema: {
        allowed_parameters: ["model", "prompt", "resolution", "ratio", "duration", "watermark", "seed", "audio_setting"],
        resolution_options: ["720P", "1080P"],
        // duration_options 故意不设；前端按模型模板里的 durationRange (3–15s, step 1) 渲染成滑块。
        supports_resolution: true,
        supports_duration: true,
        defaults: { resolution: "1080P", duration: 5 },
      },
    },
    {
      // 可灵走阿里云百炼渠道（北京地域）：DashScope 异步提交 + 轮询，
      // 与万相/HappyHorse 同一套管道；品牌图标用可灵。
      vendor: "Alibaba",
      label: "可灵 · 阿里云百炼 Kling v3",
      baseURL: "https://dashscope.aliyuncs.com/api/v1",
      apiSpec: "dashscope",
      iconKey: "kling",
      models: [
        "kling/kling-v3-video-generation",
        "kling/kling-v3-omni-video-generation",
      ],
      submitEndpoint: "/services/aigc/video-generation/video-synthesis",
      queryEndpoint: "/tasks/{taskId}",
      parameterSchema: {
        // 备注性质：video 侧后端按类型化字段构造 parameters（mode/aspect_ratio/
        // duration/audio/watermark），此清单仅作文档与管理端展示。
        allowed_parameters: ["model", "prompt", "mode", "aspect_ratio", "duration", "audio", "watermark"],
        supports_duration: true,
        defaults: { duration: 5 },
      },
    },
    {
      vendor: "Kling",
      label: "可灵 · Kling 视频（直连）",
      baseURL: "https://api.klingai.com",
      apiSpec: "custom",
      models: ["kling-v1", "kling-v1-pro", "kling-v1-6", "kling-v1-6-pro"],
      submitEndpoint: "/v1/videos/text2video",
      queryEndpoint: "/v1/videos/text2video/{taskId}",
    },
    {
      vendor: "MiniMax",
      label: "MiniMax · 海螺视频 Hailuo",
      baseURL: "https://api.minimax.chat/v1",
      apiSpec: "custom",
      models: ["MiniMax-Hailuo-02", "video-01", "video-01-live2d"],
      submitEndpoint: "/video_generation",
      queryEndpoint: "/query/video_generation?task_id={taskId}",
    },
    {
      vendor: "Vidu",
      label: "Vidu",
      baseURL: "https://api.vidu.studio/ent/v2",
      apiSpec: "custom",
      models: ["vidu-1.5", "vidu-2.0"],
    },
    {
      vendor: "Tencent",
      label: "腾讯 · 混元视频 Hunyuan-Video",
      baseURL: "https://hunyuan.tencentcloudapi.com",
      apiSpec: "custom",
      models: ["hunyuan-video"],
    },
  ],
  audio: [
    {
      vendor: "ComfyUI",
      label: "ComfyUI · Stable Audio 3 环境音效（不能说话）",
      baseURL: "http://127.0.0.1:8188",
      apiSpec: "custom",
      protocol: "native",
      models: ["stable-audio-3-small-sfx-local"],
      submitEndpoint: "/prompt",
      queryEndpoint: "/history/{taskId}",
      parameterSchema: {
        allowed_parameters: ["model", "prompt", "duration", "seed"],
        defaults: { duration: 10 },
        supports_duration: true,
        vendor_models: [{ modelName: "stable-audio-3-small-sfx-local", name: "环境音效/拟音（不能说话） · Stable Audio 3", type: "audio" }],
      },
      iconKey: "comfyui",
    },
    {
      vendor: "ComfyUI",
      label: "ComfyUI · Qwen3-TTS 描述音色说话",
      baseURL: "http://127.0.0.1:8188",
      apiSpec: "custom",
      protocol: "native",
      models: ["qwen3-tts-voice-design-local"],
      submitEndpoint: "/prompt",
      queryEndpoint: "/history/{taskId}",
      parameterSchema: {
        allowed_parameters: ["model", "prompt", "voice_description", "language", "temperature", "top_p", "seed"],
        defaults: { language: "Auto", temperature: 0.9, top_p: 0.95 },
        vendor_models: [{ modelName: "qwen3-tts-voice-design-local", name: "描述音色说话 · Qwen3-TTS", type: "audio" }],
      },
      iconKey: "comfyui",
    },
    {
      vendor: "ComfyUI",
      label: "ComfyUI · CosyVoice3 本地语音克隆",
      baseURL: "http://127.0.0.1:8188",
      apiSpec: "custom",
      protocol: "native",
      models: ["cosyvoice3-local"],
      submitEndpoint: "/prompt",
      queryEndpoint: "/history/{taskId}",
      parameterSchema: {
        allowed_parameters: ["model", "prompt", "reference_audio", "speed", "seed"],
        defaults: { speed: 1 },
        vendor_models: [{ modelName: "cosyvoice3-local", name: "音色复刻 · CosyVoice3", type: "audio" }],
      },
      iconKey: "comfyui",
    },
    // 国际
    {
      vendor: "OpenAI",
      label: "OpenAI TTS / Whisper",
      baseURL: "https://api.openai.com/v1",
      apiSpec: "openai",
      models: ["tts-1", "tts-1-hd", "whisper-1"],
    },
    {
      vendor: "ElevenLabs",
      label: "ElevenLabs",
      baseURL: "https://api.elevenlabs.io/v1",
      apiSpec: "custom",
      models: [
        "eleven_multilingual_v2",
        "eleven_turbo_v2_5",
        "eleven_flash_v2_5",
      ],
    },
    {
      vendor: "Suno",
      label: "Suno · 音乐生成",
      baseURL: "https://api.suno.ai/v1",
      apiSpec: "custom",
      models: ["chirp-v4", "chirp-v3-5", "bark"],
    },
    // 国内
    {
      vendor: "Alibaba",
      label: "阿里云 · CosyVoice",
      baseURL: "https://dashscope.aliyuncs.com/api/v1",
      apiSpec: "custom",
      models: ["cosyvoice-v1", "cosyvoice-v2", "sambert-zhichu-v1"],
    },
    {
      vendor: "Volcengine",
      label: "火山引擎 · 语音合成 TTS",
      baseURL: "https://openspeech.bytedance.com/api/v1",
      apiSpec: "custom",
      models: ["tts-en", "tts-zh", "doubao-tts"],
    },
    {
      vendor: "Tencent",
      label: "腾讯云 · 语音合成 TTS",
      baseURL: "https://tts.tencentcloudapi.com",
      apiSpec: "custom",
      models: ["tts-100", "tts-101", "tts-1003"],
    },
    {
      vendor: "Baidu",
      label: "百度智能云 · 语音合成",
      baseURL: "https://aip.baidubce.com",
      apiSpec: "custom",
      models: ["baidu-tts", "baidu-tts-female", "baidu-tts-male"],
    },
    {
      vendor: "MiniMax",
      label: "MiniMax · 语音合成",
      baseURL: "https://api.minimax.chat/v1",
      apiSpec: "custom",
      models: ["speech-01", "speech-01-turbo", "speech-01-hd"],
    },
  ],
};

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

export function listProviderConfigs(): Promise<ProviderConfig[]> {
  return apiClient.get<ProviderConfig[]>("/api/admin/provider-configs");
}

export async function createProviderConfig(
  payload: ProviderConfigPayload,
): Promise<ProviderConfig> {
  const config = await apiClient.post<ProviderConfig>("/api/admin/provider-configs", payload);
  publishRuntimeInvalidation(["models"]);
  return config;
}

export function previewProviderConfigTSImport(
  code: string,
  serviceType?: ServiceType,
): Promise<ProviderConfigTSImportPreview> {
  return apiClient.post<ProviderConfigTSImportPreview>(
    "/api/admin/provider-configs/import-ts/preview",
    { code, service_type: serviceType },
  );
}

export async function updateProviderConfig(
  id: string,
  payload: ProviderConfigPayload,
): Promise<ProviderConfig> {
  const config = await apiClient.put<ProviderConfig>(
    `/api/admin/provider-configs/${id}`,
    payload,
  );
  publishRuntimeInvalidation(["models"]);
  return config;
}

export async function deleteProviderConfig(id: string): Promise<void> {
  await apiClient.delete(`/api/admin/provider-configs/${id}`);
  publishRuntimeInvalidation(["models"]);
}

/** POST /api/admin/provider-configs/:id/reset-health — clears failure
 *  counters and cooldown so the channel re-enters rotation immediately. */
export function resetChannelHealth(id: string): Promise<ProviderConfig> {
  return apiClient.post<ProviderConfig>(
    `/api/admin/provider-configs/${id}/reset-health`,
  );
}

/** POST /api/admin/provider-configs/:id/test — probes the upstream relay
 *  to verify credentials + network path. Doesn't consume model quota. */
export async function testChannelConnectivity(
  id: string,
): Promise<ChannelTestResult> {
  try {
    return await apiClient.post<ChannelTestResult>(
      `/api/admin/provider-configs/${id}/test`,
    );
  } catch (err) {
    if (err instanceof ApiClientError && err.code === "UNEXPECTED_RESPONSE" && err.rawBody) {
      try {
        const normalized = normalizeChannelTestResultPayload(JSON.parse(err.rawBody));
        if (normalized) return normalized;
      } catch {
        // Fall through to the original API client error.
      }
    }
    throw err;
  }
}

export async function toggleProviderConfigStatus(
  id: string,
): Promise<ProviderConfig> {
  const config = await apiClient.post<ProviderConfig>(
    `/api/admin/provider-configs/${id}/toggle`,
  );
  publishRuntimeInvalidation(["models"]);
  return config;
}

// ---------------------------------------------------------------------------
// User App API
// ---------------------------------------------------------------------------

export const listAppProviderConfigs = sessionRequest(() => apiClient.get<AppProviderConfig[]>("/api/app/provider-configs"));

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

export type GeneratePayload = {
  node_id?: string;
  /** Owning canvas project (backend id). Lets the server enforce collaboration
   *  roles — a visitor (read-only) is rejected before any credit reserve. */
  project_id?: string;
  /** Client-generated idempotency key (UUID). Two submits carrying the
   *  same request_id collapse to a single queued task / upstream call,
   *  so a network retry or double-click never double-bills. */
  request_id?: string;
  provider_config_id?: string;
  service_type: string;
  model: string;
  prompt: string;
  size?: string; // image ratio: "1:1", "16:9", "auto"
  resolution?: string; // video: "480p"/"720p"
  quality?: string; // image quality: "auto"/"high"/"medium"/"low"
  duration?: number; // video duration in seconds
  aspect_ratio?: string; // video aspect ratio: "16:9", "9:16", etc.
  reference_images?: string[];
  reference_mode?: string;
  reference_video?: string;
  reference_videos?: string[];
  reference_audio?: string;
  reference_audios?: string[];
  /** Model-specific audio control: Seedance 2.5 "on"/"off"; HappyHorse "auto"/"origin". */
  audio_setting?: string;
  /** Random seed [0, 2147483647] for reproducible generation. */
  seed?: number;
  /** wan2.7 组图 (grid) mode — one request yields up to 12 images. */
  enable_sequential?: boolean;
  /** wan2.7 文生图 thinking mode (default true upstream). */
  thinking_mode?: boolean;
  edit_operation?: string;
  mask_image?: string;
  output_count?: number;
  expand_direction?: string;
  derive_from_node_id?: string;
  trim_range?: { start: number; end: number };
  crop_rect?: { x: number; y: number; width: number; height: number };
  target_tracks?: string[];
  output_format?: string;
  parameters?: Record<string, unknown>;
};

export type GenerateResult = {
  type: "text" | "url" | "queued";
  content: string;
  /** All asset URLs when one generation yields several (wan2.7 组图 / n>1);
   *  content === content_list[0]. Absent for single-asset results. */
  content_list?: string[];
  /** Generation log row id — present when the backend was able to
   *  persist a log row. Frontend stores this on the node so recovery
   *  polling (Stage 2) can ask the backend "what happened to this
   *  task?" after a client-side timeout. */
  task_id?: string;
};

export function generate(
  payload: GeneratePayload,
  signal?: AbortSignal,
): Promise<GenerateResult> {
  return apiClient.post<GenerateResult>("/api/app/generate", payload, signal);
}

/** Token-by-token streaming text generation. Returns the raw Response so the
 *  caller can read response.body as an SSE ReadableStream (EventSource can't
 *  POST a body). Frames: `data: {"type":"token"|"done"|"error", ...}\n\n`.
 *  Cookies (ccy_session) go via credentials:'include'. */
export function generateStream(
  body: {
    request_id?: string;
    model: string;
    prompt: string;
    provider_config_id?: string;
    node_id?: string;
    project_id?: string;
    image_urls?: string[];
  },
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(resolveApiUrl("/api/app/text/stream"), {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...body,
      request_id: body.request_id || globalThis.crypto?.randomUUID?.() || `stream-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    }),
    signal,
  });
}
