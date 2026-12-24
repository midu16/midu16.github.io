---
publishDate: 2026-07-01T00:00:00+00:00
title: 'Observability-Driven LLM Infrastructure: Scaling Ollama with Podman & Prometheus'
excerpt: 'To understand how these components interact, refer to the system architecture diagram below. The flow begins with the user request, passing through the …'
category: 'AI'
tags: ['Ollama', 'Podman', 'Prometheus', 'Observability', 'LocalLLM', 'Infrastructure', 'Architecture']
author: 'Mihai Idu'
---

## 📊 Observability-Driven LLM Infrastructure: Scaling Ollama with Podman & Prometheus

_Pull up a chair. Clear the terminal. Most people treat local LLMs as a 'set-and-forget' binary—they run a container, chat with a model, and call it a day. But in an engineering context, that is a liability. If you cannot measure your inference latency, monitor your VRAM pressure, or track request throughput, you aren't running a service; you're running a hobby._

_In this guide, we are going to build a production-grade local LLM stack using Ollama, Podman, and the Prometheus ecosystem. We will move from basic inference to a fully observable architecture that treats your local model as a first-class citizen of your infrastructure._

---

## 🗺️ High Level Architecture

To understand how these components interact, refer to the system architecture diagram below. The flow begins with the user request, passing through the metrics proxy for latency tracking, hitting the optimized Ollama engine for inference, while the exporter continuously scrapes internal state for Prometheus.

![Ollama Observability Architecture](/assets/images/ollama-observability-arch.png)

---

## 🛠️ The Foundation: Rootless Containerization & Hardware Acceleration

Before we touch the models, we need an execution environment that doesn't compromise the host system but still has direct access to the silicon. We use **Podman** for rootless execution, ensuring that our LLM service runs with the least privilege necessary.

### The Hardware Problem: GFX and iGPU

If you are running on modern AMD hardware (like the Radeon 700 series), Ollama needs a nudge to recognize the GPU correctly. This is where `HSA_OVERRIDE_GFX_VERSION` comes into play, tricking the runtime into using a compatible instruction set.

### Step-by-Step: Preparing the Host

1. **Persistence Layer**: Create a dedicated directory for model weights. Storing models inside the container layer leads to massive image sizes and data loss on restart.
   ```bash
   sudo mkdir -p /var/apps/ollama-models
   sudo chown -R $USER:$USER /var/apps/ollama-models
   ```
2. **Environment Configuration**: Create a tuning file `/var/apps/ollama.env`. This separates the "what" (the application) from the "how" (the hardware optimization).

---

## 🧠 Module 1: The Inference Engine — Optimized Ollama

We aren't using default settings. To make an LLM usable for agentic workflows (like Claude Code or custom ReAct agents), we need to expand the context window and optimize memory layouts.

### Deep-Dive: The Tuning Blueprint

In our `/var/apps/ollama.env`, we implement the following strategic overrides:

**1. Context Window Expansion:**
Standard LLMs often default to 2k or 4k tokens. For technical documentation analysis, this is insufficient. We push this to 64k.

- `OLLAMA_NUM_CTX=65536`
- `OLLAMA_CONTEXT_LENGTH=65536`

**2. Memory Efficiency:**
Using `OLLAMA_KV_CACHE_TYPE=q4_0` allows us to compress the Key-Value cache, reducing VRAM pressure during long convolutions without significantly degrading intelligence.

**3. Latency Reduction:**

- `OLLAMA_KEEP_ALIVE=24h`: Keeps the model in VRAM. No more waiting 10 seconds for the "cold start" on every request.
- `LLAMA_ARG_FLASH_ATTN=1`: Enables Flash Attention to speed up token generation.

### Deployment Execution

Run the engine with direct device passthrough:

```bash
podman run -d \
  --name=ollama \
  -p 11434:11434 \
  --device /dev/dri \
  --device /dev/kfd \
  --ulimit nofile=1048576:1048576 \
  --env-file /var/apps/ollama.env \
  -v /var/apps/ollama-models/:/var/apps/ollama-models/:z \
  docker.io/ollama/ollama
```

---

## 📈 Module 2: The Observability Stack — Metrics & Monitoring

An LLM is a black box. To open it, we introduce two sidecar components that transform raw API calls into time-series data.

### Component A: The Ollama Exporter

The `ollama-exporter` bridges the gap between Ollama's internal state and Prometheus. It scrapes the `/api/tags` and current model status to report how many models are loaded and their health.

**Deployment:**

```bash
podman run -d \
  --name=ollama_exporter \
  -p 9400:9400 \
  -e OLLAMA_HOST=http://ollama:11434 \
  ghcr.io/maravexa/ollama-exporter:latest
```

### Component B: The Metrics Proxy

While the exporter tells us about the _state_, the `ollama-metrics` proxy tells us about the _traffic_. It acts as a bridge, intercepting every request to measure:

- **TTFT (Time To First Token):** The critical metric for perceived responsiveness.
- **TPS (Tokens Per Second):** The actual throughput of your hardware setup.

**Deployment:**

```bash
podman run -d \
  --name=ollama_metrics_proxy \
  --net=host \
  -p 8080:8080 \
  -e OLLAMA_HOST=http://<your-ollama-ip>:11434 \
  -e PORT=8080 \
  ghcr.io/norskhelsenett/ollama-metrics:latest
```

_Note: We use `--net=host` and explicit port mapping to ensure the metrics endpoint is reachable across the local network for Prometheus scraping._

## 🎨 Module 3: The Interface Layer — Open WebUI

While a CLI or API is sufficient for automation, a sophisticated frontend is essential for human interaction and document management. **Open WebUI** provides a professional-grade interface that transforms the raw Ollama API into a full-featured AI workstation.

### Deployment & Persistence

To ensure chat history, user accounts, and uploaded documents persist across updates, we map the backend data to a host directory. This allows for seamless backups of the `webui.db` and the internal vector database.

```bash
podman run -d \
  --name=open-webui \
  --net=host \
  -e PORT=3092 \
  -e OLLAMA_BASE_URL=http://<your-ollama-ip>:11434 \
  -v /var/apps/open-webui:/app/backend/data:Z \
  ghcr.io/open-webui/open-webui:main
```

### Engineering Advantages

- **Integrated RAG**: Through the built-in vector database, you can upload technical documentation and query it using your local models without writing a separate ingestion pipeline.
- **Model Orchestration**: Manage Ollama model pulls and parameter tuning (temperature, top-k) directly from the UI.
- **User Management**: Provide multi-user access to a single powerful inference node while maintaining isolated chat histories.

---

## ⚖️ Module 4: Integration & Verification

Now we verify that our "Hardened" stack is actually performing as expected.

### Testing the Context Window

To verify that the 64k context window is active, use a large prompt or a long-form document and monitor for `OOM` (Out of Memory) errors. Because we set `OLLAMA_KV_CACHE_TYPE=q4_0`, your VRAM usage should remain stable even as the conversation grows.

### The Observability Loop

1. **Prometheus Scrape**: Configure Prometheus to scrape port `9400`.
2. **Grafana Dashboard**: Build a dashboard focusing on:
   - **VRAM Saturation**: Is the model fully offloaded? (`LLAMA_ARG_N_GPU_LAYERS=999`).
   - **Inference Latency**: Compare your TPS against different quantization levels (q4 vs q8).

---

## 🏁 Final Wrap-up: From Hobby to Infrastructure

We've moved from a simple binary to a professional AI inference stack. By implementing the following, we've ensured our local LLM is production-ready:

1. **Hardware Alignment**: GFX overrides for GPU stability.
2. **Performance Tuning**: 64k context and Flash Attention for agentic utility.
3. **Infrastructure Standards**: Rootless Podman with volume persistence.
4. **Full Observability**: Prometheus integration to eliminate the "black box" problem.
5. **Human Interface**: Open WebUI for RAG and orchestration.

_The goal isn't just to run a model; it's to know exactly why that model is slow, where the bottleneck is, and how to scale it. Now you have the blueprint—go build your own ironclad inference station._
