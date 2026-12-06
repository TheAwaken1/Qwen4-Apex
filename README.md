# Qwen4 Apex

Qwen4 Apex runs [Qwen4-35B-A3B](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF) locally through llama.cpp. The browser interface includes streaming chat, collapsible reasoning, image and video attachments, PDF and DOCX text extraction, Canvas previews, and a Hermes connection panel.

## Run in Pinokio

1. Open **Qwen4 Apex** and choose **Install**. Pinokio downloads the CUDA runtime and two UD-IQ4_XS weight shards plus the F16 vision projector. Allow at least 40 GB free on an SSD for setup and downloads.
2. Choose **Start (RTX 12 GB)**, **Start (RTX 16 GB)**, **Start (RTX 24 GB)**, or **Start (RTX 32 GB)** for your card. The 24 GB and 32 GB presets download their extra weights on first use. Loading the weights and warming up CUDA can take several minutes. Once Qwen4 is ready, Pinokio opens **Open Web UI** and shows the local API URL under **API Models**.
3. Open **Metrics** in chat or choose **Dashboard** in Pinokio to see prefill progress, live decode speed, context usage, request counts, and GPU memory and utilization. The reply footer shows decode speed while the model thinks or writes. The dashboard shows a server-wide average when idle.

Use **Track from now** in **Token totals** before a task to measure its usage across requests, including Hermes continuations and summaries. The total includes new prompt tokens, reused prompt tokens, and generated tokens from all clients using this server during the tracked period. **Context in slot** and **Context high-water mark** report single-window usage.

**Update** pulls the configured Git upstream when available and checks the runtime and model files. **Reset** removes the local runtime, weights, and PDF environment. Install again to restore them.

## Performance profiles

All presets start with a 32,768-token context, Q4_0 K/V caches, Flash Attention, and two-token MTP speculative decoding.

| Preset | Unsloth quant | CPU MoE placement | Extra download after Install |
| --- | --- | --- | --- |
| RTX 12 GB | UD-IQ4_XS | 28 CPU layers and a 1,280 MiB expert cache | None |
| RTX 16 GB | UD-IQ4_XS | 24 CPU layers and a 2,560 MiB expert cache | None |
| RTX 24 GB | UD-Q4_K_XL | Starts with 8 CPU layers and can offload more if free VRAM is low | 24.7 GB |
| RTX 32 GB | UD-Q5_K_XL | Targets all GPU expert layers when free VRAM permits | 43.2 GB |

The larger presets check GPU capacity before downloading. The 24 GB preset reuses the IQ4 Engram shard from Install. The 32 GB preset uses its own Q5_1 Engram shard. Regular CPU weights use `--load-mode none`, which lets llama.cpp keep host experts in pinned memory for faster GPU uploads. [Unsloth model files](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/main) · [llama.cpp MoE cache documentation](https://github.com/ggml-org/llama.cpp/blob/b12977/docs/moe-cache.md)

The vision projector runs on the CPU. The Engram table stays on the CPU and is read on demand from the second shard. Cold prompts can take longer while the OS reads pages from disk. Throughput depends on available RAM and VRAM, drive latency, and the prompt. [Unsloth’s shard documentation](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/blob/main/engram/README.md)

If the model is installed on a hard drive, you can copy the Engram shard to an SSD and set its absolute path in the project's Pinokio environment. Use `QWEN4_ENGRAM_PATH` for the IQ4 shard shared by the 12, 16, and 24 GB presets. Use `QWEN4_ENGRAM_Q5_PATH` for the 32 GB preset's UD-Q5_K_XL second shard. Clear the corresponding variable before removing the copy.

Set `QWEN4_CONTEXT=65536` in the project's Pinokio environment and restart to serve a 64K window with MTP and the preset's expert cache. This meets Hermes's 64,000-token minimum. For a 262,144-token window, set `QWEN4_CONTEXT=262144`. That mode gives the context cache the VRAM used for acceleration in the smaller modes. Remove the setting to return to 32K.

The launcher targets x64 Windows and Ubuntu-compatible x64 Linux with a CUDA-capable NVIDIA driver. Close other GPU-heavy apps to free VRAM when needed. [llama.cpp v1.1.1 CUDA nightly b12977](https://github.com/ggml-org/llama.cpp/releases/tag/b12977) · [Qwen4 support](https://github.com/ggml-org/llama.cpp/pull/33626)

The 12 GB preset was tested on an RTX 3060 running Linux at 32K context. The 16 GB preset was tested on an RTX 5080 running Windows at 32K and 64K. The 24 GB and 32 GB recipes have configuration checks and are awaiting hardware benchmarks.

## Chat tools

- **History** reopens, renames, and deletes saved chats. **New Chat** starts a separate conversation. Apex saves sent messages, replies, the model's context summary, image previews, video keyframes, MP3 attachments, and extracted document text in `app/chat-history/`. Saved chats survive restarts and the Pinokio Reset action. Delete a chat from History to remove its local copy. Hermes Desktop manages its own history.
- The browser chat defaults to 15,000 output tokens per generation pass. **Auto-continue** keeps an unfinished reply going, summarizes earlier messages when it needs a fresh context window, and asks the model to check for missing deliverables when it stops. You can stop a reply at any time. The full transcript stays visible, and the context indicator tracks the active window. Turn off **Auto-continue** in **Settings** to cap the full reply at the configured output limit.
- Paste or drop images, attach a video to sample keyframes, and upload PDFs, DOCX, text, or code files. PDF extraction requires selectable text.
- Attach an MP3 up to 32 MiB and ask Apex to use it in HTML, for example as music in a game. The model receives a file reference. Canvas **Save** embeds the audio in the downloaded HTML for offline playback.
- Use **Canvas** to preview, inspect, or download HTML and SVG generated in chat. If an inline preview reports a script error, Apex asks the local model for a complete replacement and relaunches it automatically. Repairs are saved in the chat.
- Start Qwen4 with at least 64K context, then use **Connect Hermes** to add the running model and its context length to a selected Hermes profile. Reconnect after changing the context size so Hermes can plan compression. Leave the default-model box unchecked to keep your current model. Enable port pinning to keep the same API endpoint across launches. Before editing Hermes, the launcher saves a timestamped config backup.

## OpenAI-compatible API

Set `BASE` to the URL displayed under **Open Web UI**, with no trailing slash. The model ID is `Qwen4-35B-A3B`.

### curl

```sh
curl "$BASE/v1/models"
curl "$BASE/v1/chat/completions" -H "Content-Type: application/json" \
  -d '{"model":"Qwen4-35B-A3B","messages":[{"role":"user","content":"Give me a short introduction."}],"max_tokens":128}'
```

### Python

```python
import os
from openai import OpenAI

client = OpenAI(base_url=os.environ["BASE"] + "/v1", api_key="local")
response = client.chat.completions.create(
    model="Qwen4-35B-A3B",
    messages=[{"role": "user", "content": "Give me a short introduction."}],
    max_tokens=128,
)
print(response.choices[0].message.content)
```

### JavaScript

```js
const response = await fetch(process.env.BASE + "/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: "Give me a short introduction." }],
    max_tokens: 128
  })
})
console.log((await response.json()).choices[0].message.content)
```

Use `stream: true` for server-sent events. For vision, send a typed `image_url` with a base64 image data URL in the message. `GET /health` reports server readiness and `GET /metrics` returns llama.cpp’s Prometheus metrics.

The server listens on loopback. The local API has no API key requirement.

## License

The launcher source uses the [Apache License 2.0](LICENSE). Downloaded runtimes and model files use their respective upstream licenses.
