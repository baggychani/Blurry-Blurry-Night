import {
  env,
  PreTrainedModel,
  PretrainedConfig,
  RawImage,
  Tensor,
} from "@huggingface/transformers";
import { refineMatte } from "./guidedFilter";
import type { InferenceMap } from "./imageInferenceProtocol";

const INPUT_SIZE = 320;
const MODEL_LOAD_GRACE_MS = 6_000;
const CHANNEL_MEAN = [0.485, 0.456, 0.406];
const CHANNEL_STD = [0.229, 0.224, 0.225];

let modelPromise: Promise<PreTrainedModel> | null = null;

async function loadModel() {
  const allowLocalModels = env.allowLocalModels;
  env.allowLocalModels = true;
  try {
    return await PreTrainedModel.from_pretrained(
      `${process.env.NEXT_PUBLIC_APP_BASE_PATH ?? ""}/models`,
      {
        config: new PretrainedConfig({ model_type: "u2net" }),
        local_files_only: true,
        subfolder: "",
        model_file_name: "u2netp",
        device: "wasm",
        dtype: "fp32",
      }
    );
  } finally {
    env.allowLocalModels = allowLocalModels;
  }
}

export async function estimateInitialSubject(
  image: RawImage
): Promise<InferenceMap | null> {
  modelPromise ??= loadModel().catch((error) => {
    modelPromise = null;
    throw error;
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const model = await Promise.race([
      modelPromise,
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), MODEL_LOAD_GRACE_MS);
      }),
    ]);
    if (!model) return null;

    const rgb = (await image.resize(INPUT_SIZE, INPUT_SIZE)).rgb().data;
    const pixelCount = INPUT_SIZE * INPUT_SIZE;
    const data = new Float32Array(pixelCount * 3);
    for (let channel = 0; channel < 3; channel++) {
      for (let i = 0; i < pixelCount; i++) {
        data[channel * pixelCount + i] =
          (rgb[i * 3 + channel] / 255 - CHANNEL_MEAN[channel]) / CHANNEL_STD[channel];
      }
    }

    const output = await model({
      "input.1": new Tensor("float32", data, [1, 3, INPUT_SIZE, INPUT_SIZE]),
    });
    const alpha = output["1959"]?.data;
    if (!(alpha instanceof Float32Array) || alpha.length !== pixelCount) return null;
    // 320×320 결과를 사진 크기로 올리면서 실제 경계에 맞춘다.
    const guide = image.rgb();
    return {
      data: refineMatte(
        { data: guide.data, width: guide.width, height: guide.height, channels: 3 },
        { data: alpha, width: INPUT_SIZE, height: INPUT_SIZE, scale: 1 }
      ),
      width: guide.width,
      height: guide.height,
    };
  } catch (error) {
    console.warn("[DepthWorker] Initial subject selection unavailable:", error);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
