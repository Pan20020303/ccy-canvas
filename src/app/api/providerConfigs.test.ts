import { afterEach, describe, expect, it, vi } from "vitest";

import {
  generateStream,
  getProviderModelDisplayName,
  getProviderModelPresentation,
  getEndpointPreview,
  previewProviderConfigTSImport,
  supportsCustomSubmitQueryEndpoints,
  testChannelConnectivity,
  VENDOR_TEMPLATES,
} from "./providerConfigs";

describe("provider model display names", () => {
  it("uses the configured display name without replacing the real model id", () => {
    const presentation = getProviderModelPresentation([
      {
        parameter_schema: {
          vendor_models: [
            { name: "qwen3.7-max", modelName: "qwen3.7-max-2026-06-08", type: "text" },
            { name: "内部模型", model_name: "hidden-model", hidden: true },
          ],
        },
      },
    ]);

    expect(getProviderModelDisplayName("qwen3.7-max-2026-06-08", presentation)).toBe("qwen3.7-max");
    expect(getProviderModelDisplayName("unknown-model", presentation)).toBe("unknown-model");
    expect(presentation.hiddenModels.has("hidden-model")).toBe(true);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("stream billing identity", () => {
  it("sets a request ID per submit and preserves explicit IDs for replay", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetch);
    const body = { model: "offline", prompt: "test" };
    await generateStream(body);
    await generateStream(body);
    await generateStream({ ...body, request_id: "retry-id" });
    const ids = fetch.mock.calls.map(([, init]) => JSON.parse(init.body).request_id);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).toBe("retry-id");
  });
});

describe("supportsCustomSubmitQueryEndpoints", () => {
  it("only allows custom profiles to configure submit/query endpoints", () => {
    expect(supportsCustomSubmitQueryEndpoints("custom")).toBe(true);
    expect(supportsCustomSubmitQueryEndpoints("openai")).toBe(false);
    expect(supportsCustomSubmitQueryEndpoints("ark")).toBe(false);
  });
});

describe("ManjuAPI MiniMax H3 provider template", () => {
  it("uses the dedicated videos endpoint and fixed H3 capabilities", () => {
    const template = VENDOR_TEMPLATES.video.find((item) => item.models.includes("MiniMax H3"));
    expect(template).toMatchObject({
      vendor: "ManjuAPI",
      baseURL: "https://manjuapi.com",
      apiSpec: "custom",
      submitEndpoint: "/v1/videos",
      queryEndpoint: "/v1/videos/{taskId}",
    });
    expect(template?.parameterSchema?.resolution_options).toEqual(["2k"]);
    expect(template?.parameterSchema?.duration_options).toEqual([10, 15]);
    expect(template?.parameterSchema?.defaults).toMatchObject({
      duration: 10,
      aspect_ratio: "16:9",
      resolution: "2k",
      input_reference_min: 2,
      input_reference_max: 5,
    });
  });
});

describe("local MiniMax H3 provider template", () => {
  it("offers the native, Director, U09 dual-stage, and drama workbench profiles", () => {
    const template = VENDOR_TEMPLATES.video.find((item) => item.models.includes("minimax-h3-director-local"));
    expect(template?.models).toEqual([
      "minimax-h3-t2v-ref2v-turbo-local",
      "minimax-h3-director-local",
      "minimax-h3-u09-redraw-dual-fast-local",
      "minimax-h3-u09-no-codec-dual-upscale-local",
      "minimax-h3-drama-workbench-local",
    ]);
    expect(template?.parameterSchema?.quality_options).toEqual(["极速", "官方8步", "音画分采8步", "均衡二采", "高质二采"]);
    expect(template?.parameterSchema?.models?.["minimax-h3-director-local"]?.defaults).toMatchObject({
      duration: 30,
      aspect_ratio: "9:16",
      input_reference_max: 9,
    });
    expect(template?.parameterSchema?.models?.["minimax-h3-u09-redraw-dual-fast-local"]?.quality_options).toEqual([
      "平衡 8+3步",
      "精细 12+4步",
    ]);
    expect(template?.parameterSchema?.models?.["minimax-h3-u09-no-codec-dual-upscale-local"]?.quality_options).toEqual([
      "原生 20+3步",
      "精细 24+4步",
    ]);
  });

  it("offers separate audio/video sampling only for the short-video profile without changing defaults", () => {
    const schema = VENDOR_TEMPLATES.video.find((item) => item.models.includes("minimax-h3-t2v-ref2v-turbo-local"))?.parameterSchema;
    expect(schema?.quality_options).toContain("音画分采8步");
    expect(schema?.defaults?.quality).toBe("极速");
    expect(schema?.models?.["minimax-h3-t2v-ref2v-turbo-local"]).toMatchObject({
      quality_options: ["极速", "官方8步", "音画分采8步", "均衡二采", "高质二采"],
      defaults: { quality: "极速" },
    });
    expect(schema?.models?.["minimax-h3-director-local"]).toMatchObject({
      quality_options: ["极速", "均衡二采", "高质二采"],
      defaults: { quality: "极速" },
    });
  });
});

describe("ManjuAPI Grok Imagine provider templates", () => {
  it("separates the legacy text endpoint from the 1.5 videos endpoint", () => {
    const text = VENDOR_TEMPLATES.video.find((item) => item.models.includes("grok-imagine-video"));
    expect(text).toMatchObject({
      vendor: "ManjuAPI",
      submitEndpoint: "/v1/chat/completions",
      queryEndpoint: "/v1/videos/{taskId}",
    });
    expect(text?.parameterSchema?.duration_options).toEqual([6, 10]);

    const grok15 = VENDOR_TEMPLATES.video.find((item) => item.models.includes("grok-imagine-video-1.5-fast"));
    expect(grok15).toMatchObject({
      vendor: "ManjuAPI",
      submitEndpoint: "/v1/videos",
      queryEndpoint: "/v1/videos/{taskId}",
    });
    expect(grok15?.models).toContain("grok-imagine-video-1.5-preview");
    expect(grok15?.parameterSchema?.models?.["grok-imagine-video-1.5-fast"]?.duration_options).toEqual([6, 10, 15]);
    expect(grok15?.parameterSchema?.models?.["grok-imagine-video-1.5-fast"]?.defaults).toMatchObject({
      input_reference_min: 1,
      input_reference_max: 7,
    });
    expect(grok15?.parameterSchema?.models?.["grok-imagine-video-1.5-preview"]?.duration_options).toEqual([10, 15]);
  });
});

describe("official Jimeng Seedance provider template", () => {
  it("adds the exact Ark 2.5 model without replacing existing versions or relay endpoints", () => {
    const template = VENDOR_TEMPLATES.video.find((item) => item.models.includes("doubao-seedance-2-5-260628"));
    expect(template).toMatchObject({
      vendor: "Volcengine", label: "火山引擎 · 即梦 Seedance",
      baseURL: "https://ark.cn-beijing.volces.com/api/v3", apiSpec: "ark",
    });
    expect(template?.models[0]).toBe("doubao-seedance-2-5-260628");
    expect(template?.models).toContain("doubao-seedance-2-0-260128");
    expect(template?.models).toContain("doubao-seedance-1-5-pro-251215");
    expect(getEndpointPreview("video", "ark")).toContain("/contents/generations/tasks");
  });
});

describe("CTYun edge AI gateway templates", () => {
  it("exposes the documented Cdance task channel and exact model ids", () => {
    const template = VENDOR_TEMPLATES.video.find((item) => item.models.includes("cdance2.5-0807"));
    expect(template).toMatchObject({
      vendor: "CTYun",
      baseURL: "https://ai.ctaigw.cn/v1",
      apiSpec: "ark",
      protocol: "native",
    });
    expect(template?.models).toEqual([
      "cdance2.0-0807",
      "cdance2.0-fast-0807",
      "cdance2.0-mini-0807",
      "cdance2.5-0807",
      "cdance2.0-0813",
    ]);
    expect(template?.parameterSchema?.models?.["cdance2.0-0807"]?.resolution_options)
      .toEqual(["480p", "720p", "1080p", "4k"]);
    expect(template?.parameterSchema?.models?.["cdance2.0-fast-0807"]?.resolution_options)
      .toEqual(["480p", "720p"]);
  });

  it("exposes the gateway's case-sensitive Seedream model", () => {
    const template = VENDOR_TEMPLATES.image.find((item) => item.models.includes("Doubao-Seedream-5.0-lite"));
    expect(template).toMatchObject({
      vendor: "CTYun",
      baseURL: "https://ai.ctaigw.cn/v1",
      apiSpec: "ark",
    });
  });
});

describe("HopBase Midjourney V8.2 provider template", () => {
  it("keeps its key group separate and shows asynchronous image endpoints", () => {
    const template = VENDOR_TEMPLATES.image.find(item => item.models.includes("midjourney-v8-2"));
    expect(template).toMatchObject({
      vendor: "HopBase", baseURL: "https://api.hop-base.com", apiSpec: "custom", protocol: "native",
      models: ["midjourney-v8-2"],
      submitEndpoint: "/v1/images/generations", queryEndpoint: "/v1/video/tasks/{taskId}",
    });
    expect(template?.parameterSchema?.allowed_parameters).toEqual(["model", "prompt", "images", "n"]);
    expect(template?.parameterSchema?.defaults?.n).toBe(4);
    expect(getEndpointPreview("image", template!.apiSpec, template!.submitEndpoint, template!.queryEndpoint, template!.baseURL))
      .toBe("提交 /v1/images/generations · 查询 /v1/video/tasks/{taskId}");
  });
});

describe("HopBase Seedance provider template", () => {
  it("uses the documented task endpoints and exposes 2.5 plus 2.0 variants", () => {
    const template = VENDOR_TEMPLATES.video.find((item) => item.models.includes("dreamina-seedance-2-5-260628"));
    expect(template).toMatchObject({
      baseURL: "https://api.hop-base.com",
      apiSpec: "custom",
      protocol: "native",
      submitEndpoint: "/v1/video/generate",
      queryEndpoint: "/v1/video/tasks/{taskId}",
    });
    expect(template?.models).toContain("dreamina-seedance-2-5-260628");
    expect(template?.models).toContain("doubao-seedance-2-5-260628-a");
    expect(template?.parameterSchema?.models?.["doubao-seedance-2-5-260628-a"]?.resolution_options).toEqual(["480p", "720p", "1080p"]);
    expect(template?.models).toContain("doubao-seedance-2-0-260128-a");
    expect(template?.parameterSchema?.models?.["dreamina-seedance-2-5-260628"]?.resolution_options).toEqual(["480p", "720p", "1080p"]);
    expect(template?.parameterSchema?.models?.["dreamina-seedance-2-0-260128"]?.resolution_options).toContain("4k");
  });
});

describe("HopBase MiniMax H3 provider template", () => {
  it("exposes the three exact MiniMax v2 model IDs and their distinct limits", () => {
    const template = VENDOR_TEMPLATES.video.find((item) => item.models.includes("MiniMax-H3"));
    expect(template).toMatchObject({
      vendor: "HopBase",
      baseURL: "https://api.hop-base.com",
      protocol: "native",
      submitEndpoint: "/v1/video/generate",
      queryEndpoint: "/v1/video/tasks/{taskId}",
    });
    expect(template?.models).toEqual(["MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-SelfHosted"]);
    expect(template?.parameterSchema?.models?.["MiniMax-H3"]?.resolution_options).toEqual(["768P", "2K"]);
    expect(template?.parameterSchema?.models?.["MiniMax-H3-Max"]?.duration_options?.[0]).toBe(5);
    expect(template?.parameterSchema?.models?.["MiniMax-H3-SelfHosted"]?.resolution_options)
      .toEqual(["480P", "768P", "1080P", "2K", "4K"]);
    expect(template?.parameterSchema?.allowed_parameters).toContain("aigc_watermark");
    expect(template?.parameterSchema?.allowed_parameters).not.toContain("prompt");
  });
});

describe("HopBase Grok Imagine Video 1.5 provider template", () => {
  it("uses the HopBase unified async video gateway", () => {
    const template = VENDOR_TEMPLATES.video.find((item) => item.models.includes("grok-imagine-video-1.5"));
    expect(template).toMatchObject({
      vendor: "HopBase",
      baseURL: "https://api.hop-base.com",
      protocol: "native",
      submitEndpoint: "/v1/video/generate",
      queryEndpoint: "/v1/video/tasks/{taskId}",
    });
    expect(template?.parameterSchema?.aspect_ratio_options).toEqual([
      "16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3",
    ]);
    expect(template?.parameterSchema?.resolution_options).toEqual(["480p", "720p", "1080p"]);
    expect(template?.parameterSchema?.allowed_parameters).toContain("content");
    expect(template?.parameterSchema?.allowed_parameters).toContain("aspect_ratio");
    expect(template?.parameterSchema?.allowed_parameters).not.toContain("ratio");
    expect(template?.parameterSchema?.allowed_parameters).not.toContain("reference_images");
    expect(template?.parameterSchema?.allowed_parameters).toContain("generate_audio");
    expect(template?.parameterSchema?.allowed_parameters).not.toContain("watermark");
    expect(template?.parameterSchema?.defaults).toMatchObject({ generate_audio: true });
    expect(template?.parameterSchema?.models?.["grok-imagine-video-1.5"]?.allowed_parameters).toContain("generate_audio");
    expect(template?.parameterSchema?.models?.["grok-imagine-video-1.5"]?.allowed_parameters).not.toContain("watermark");
    expect(template?.parameterSchema?.models?.["grok-imagine-video-1.5"]?.defaults).toMatchObject({ generate_audio: true });
  });
});

describe("HopBase MiniMax H3 provider templates", () => {
  it("keeps H3 and H3 Max model-specific limits in their unified provider group", () => {
    const h3 = VENDOR_TEMPLATES.video.find((item) => item.models.includes("MiniMax-H3"));
    const max = VENDOR_TEMPLATES.video.find((item) => item.models.includes("MiniMax-H3-Max"));
    expect(h3).toMatchObject({
      vendor: "HopBase", baseURL: "https://api.hop-base.com",
      submitEndpoint: "/v1/video/generate", queryEndpoint: "/v1/video/tasks/{taskId}",
      models: ["MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-SelfHosted"],
    });
    expect(max).toBe(h3);
    expect(h3?.parameterSchema?.models?.["MiniMax-H3"]?.resolution_options).toEqual(["768P", "2K"]);
    expect(max?.parameterSchema?.models?.["MiniMax-H3-Max"]?.resolution_options).toEqual(["480P", "768P"]);
    expect(h3?.parameterSchema?.allowed_parameters).toEqual([
      "model", "content", "resolution", "duration", "ratio", "aigc_watermark",
    ]);
  });
});

describe("getEndpointPreview", () => {
  it("shows separate OpenAI-compatible image generation and edit endpoints", () => {
    expect(getEndpointPreview("image", "openai")).toBe(
      "生成 /images/generations · 编辑 /images/edits",
    );
  });

  it("shows RelayBases image endpoints with the documented v1 prefix", () => {
    expect(
      getEndpointPreview(
        "image",
        "openai",
        "",
        "",
        "https://image-2.relaybases.com",
      ),
    ).toBe("生成 /v1/images/generations · 编辑 /v1/images/edits");
  });

  it("shows Ark image references using the generations endpoint", () => {
    expect(getEndpointPreview("image", "ark")).toBe(
      "生成 /images/generations · 编辑 /images/generations",
    );
  });

  it("derives a custom image edit sibling from a generations submit endpoint", () => {
    expect(
      getEndpointPreview("image", "custom", "/v1/images/generations"),
    ).toBe("生成 /v1/images/generations · 编辑 /v1/images/edits");
  });

  it("shows Ark video task endpoints", () => {
    expect(getEndpointPreview("video", "ark")).toBe(
      "提交 /contents/generations/tasks · 查询 /contents/generations/tasks/{taskId}",
    );
  });
});

describe("previewProviderConfigTSImport", () => {
  it("posts TS code to the admin preview endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            service_type: "image",
            vendor: "Demo",
            name: "Demo TS",
            api_spec: "custom",
            protocol: "openai_compatible",
            base_url: "https://example.com/v1",
            model_list: ["demo-image"],
            icon: { key: "openai" },
          },
          request_id: "req_test",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const preview = await previewProviderConfigTSImport("export const vendor = {}");

    expect(preview.icon?.key).toBe("openai");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/provider-configs/import-ts/preview",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ code: "export const vendor = {}" }),
      }),
    );
  });
});

describe("testChannelConnectivity", () => {
  it("accepts the Huma raw success body returned by the backend test endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          $schema: "http://127.0.0.1:8800/schemas/TestChannelOutputBody.json",
          ok: true,
          http_status: 200,
          latency_ms: 54,
          request_id: "req_test",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(testChannelConnectivity("provider-1")).resolves.toEqual({
      ok: true,
      http_status: 200,
      latency_ms: 54,
      error_msg: undefined,
    });
  });
});
