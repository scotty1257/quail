---

license: mit
license_link: https://huggingface.co/ornith-ai/Ornith-1.5-122B/blob/main/LICENSE
pipeline_tag: text-generation
base_model:

- ornith-ai/Ornith-1.5-122B
  tags:
- ornith
- qwen3_5_moe
- unsloth

---

# Run Ornith-1.5-122B via the [Unsloth Desktop](https://unsloth.ai/docs/desktop)

<div>
<p style="margin-top: 0;margin-bottom: 0;">
   <em>See <a href="https://unsloth.ai/docs/basics/unsloth-dynamic-v3.0-gguf">Unsloth Dynamic 3.0 GGUFs</a> for our quantization benchmarks.</em>
  </p>
  <div style="display: flex; gap: 5px; align-items: center; ">
    <a href="https://github.com/unslothai/unsloth/">
      <img src="https://github.com/unslothai/unsloth/raw/main/images/unsloth%20new%20logo.png" width="133">
    </a>
    <a href="https://discord.gg/unsloth">
      <img src="https://github.com/unslothai/unsloth/raw/main/images/Discord%20button.png" width="173">
    </a>
    <a href="https://unsloth.ai/docs/desktop">
      <img src="https://raw.githubusercontent.com/unslothai/unsloth/refs/heads/main/images/documentation%20green%20button.png" width="143">
    </a>
  </div>
</div>

<div style="display: flex; gap: 8px; align-items: flex-start;">
  <img src="assets/size_vs_kld.png" alt="Ornith-1.5-122B Unsloth GGUF KLD vs size" style="width: 50%; min-width: 0; margin: 0;">
  <img src="assets/size_vs_top1.png" alt="Ornith-1.5-122B Unsloth GGUF top-1 accuracy vs size" style="width: 50%; min-width: 0; margin: 0;">
</div>

---

<img width="600px" src="assets/ornith_logo.png">

# Ornith-1.5-122B

Chirp Chirp! 🐦 We are introducing Ornith-1.5, a major step toward building foundation models through end-to-end self-improvement.

Ornith-1.5 extends Ornith-1.0 (which was developed on top of Qwen3.5 and Gemma4 with additional continued pretraining, mid-training, and post-training) by expanding the self-improvement loop from scaffold and rollout optimization to jointly optimizing task generation, scaffold construction, and solution rollouts. Rather than relying on a fixed set of human-curated tasks and manually designed harnesses, Ornith-1.5 continuously generates new training tasks, discovers effective strategies for solving them, and improves the policy through reinforcement learning. For more details on the task, harness, and rollout reward design, please refer to our [blog](https://ornith.ai/ornith_1_5.html).
<img style="width: 100%; max-width: 900px;" src="https://huggingface.co/ornith-ai/Ornith-1.5-122B/resolve/main/assets/ornith_122b_eval.png" alt="Ornith 1.5 122B Benchmark Results" title="Ornith 1.5 122B Benchmark Results">

## Ornith 1.5 122B

This model card documents **Ornith-1.5-122B**, the most lightweight member of the Ornith-1.5 family — a 122B MOE model designed for efficient single-GPU deployment, and edge-deployable on mobile devices via its quantized Ornith-1.5-122B-Mobile variant.

### Benchmarks

<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;width:120%;margin:0 auto;padding:16px 0">
<table style="width:120%;table-layout:fixed;border-collapse:collapse;font-size:13px">
<thead><tr>
<th style="width:22%;padding:10px 7px;text-align:left;font-weight:600;border-bottom:2px solid #FD8E5B;color:#FD8E5
