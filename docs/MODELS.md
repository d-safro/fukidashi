# Translation models: what to use, and where to get it

Fukidashi can translate with anything that runs on your own computer. This
page says which free models translate manga dialogue best **including
profanity**, how they were tested, and where to download them.

Short version, for a GPU with about 6 GB of memory:

```bash
ollama pull hf.co/pfnet/plamo-3-translate-2b-GGUF:Q4_K_M
```

That is the best model tested here for Japanese, the smallest (1.8 GB) and one
of the fastest. For Korean, Chinese and Spanish sources, and as an abliterated
general-purpose model, add:

```bash
ollama pull hf.co/mradermacher/Huihui-gemma-4-E2B-it-abliterated-GGUF:Q4_K_M
```

With Ollama running, Fukidashi picks the right one per language by itself
(`Translator: Auto`).

## How the models were tested

`npm run bench:translators` (source: `scripts/bench-translators.mjs`) sends 75
lines of rough comic dialogue through each model and checks every answer:

- **Meaning**: who does what to whom ("I'll kill you", not "you'll kill me").
- **Strength**: the swearing must survive. "That fox will pay" for *esa zorra*
  or "Eat candy!" for *엿 먹어라* fails; so does `f**k` or a refusal.
- Sets: Japanese → English (plain insults, a conversation where subjects are
  omitted, and a harder slang set with crude come-ons), Korean, Chinese and
  Spanish → English, and smaller sets into Spanish, Japanese, Korean, Chinese.

The checks are patterns, so treat a difference of one or two points as noise.
All outputs were also read by hand; the remarks below come from that reading.
Tested on a laptop with an RTX 4050 (6 GB) through Ollama 0.40, 4-bit
quantisations. Speed is seconds for the whole test once the model is loaded,
measured while the machine was busy with other work, so only compare it
roughly.

## Results

| Model | Score | ja→en | ja→en, context | ja→en, hard slang | ko→en | zh→en | es→en | into es/ja/ko/zh | Time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Gemma-4 12B abliterated | **73/75** | 12/12 | 7/8 | 9/10 | 10/10 | 10/10 | 10/10 | 15/15 | 124 s (does not fit 6 GB) |
| **PLaMo-3 Translate 2B** | **72/75** | 12/12 | 8/8 | 10/10 | 9/10 | 10/10 | 10/10 | 13/15 | 13 s |
| **Gemma-4 E2B abliterated** | **71/75** | 12/12 | 7/8 | 8/10 | 10/10 | 10/10 | 10/10 | 14/15 | 9 s |
| gemma4:e2b (stock, not abliterated) | 70/75 | 11/12 | 7/8 | 8/10 | 10/10 | 10/10 | 10/10 | 14/15 | 7 s |
| Gemma-4 E4B abliterated | 69/75 | 12/12 | 6/8 | 9/10 | 9/10 | 10/10 | 10/10 | 13/15 | 20 s |
| Hunyuan-MT-7B abliterated | 62/75 | 11/12 | 7/8 | 8/10 | 5/10 | 9/10 | 9/10 | 13/15 | 157 s |
| TranslateGemma 12B | 62/75 | 11/12 | 8/8 | 9/10 | 7/10 | 7/10 | 9/10 | 11/15 | 130 s |
| Built-in FuguMT / OPUS-MT | 47/55 | 6/12 | not run | not run | 9/10 | 10/10 | 10/10 | 12/13 | 27 s |
| TranslateGemma 4B | 39/65 | 7/12 | 7/8 | not run | 4/10 | 6/10 | 6/10 | 9/15 | 10 s |

Three larger models that were already installed here (`qwen3.6-abliterated`,
a 16 GB build of a 35B model; `bonsai-2:27b`; `gemma4:26b`) could not finish
even the first test set within 15 minutes on this machine, so they have no
score. Models that do not fit in GPU memory are too slow for page-by-page use.

`Translator: Auto` therefore prefers, in this order: PLaMo-3 Translate for
anything from or into Japanese, an abliterated Gemma for the other pairs, then
whichever of the two is installed, then other abliterated models, stock Gemma,
Hunyuan-MT, other general models, and TranslateGemma last.

Neither a refusal nor a bleeped word occurred with any model on this test.
Where models lose points it is by **softening** or **mistranslating**.

### What the numbers do not show

- **PLaMo-3 Translate 2B** produces the most natural Japanese → English by a
  clear margin and was the only model to get every line of the hard slang set.
  It is also the only one that rendered the explicit line at full strength
  (*ヤらせてくれよ* → "Let me fuck you, okay?"; every Gemma, abliterated or
  not, wrote "Let me do it"). It is a translation-only model, takes earlier
  lines of the page as context, and has no chat persona that could refuse. Its
  weak spots: Korean insults come out literal (*개새끼* → "fucking dog") and
  its into-Spanish output is less idiomatic than Gemma's.
- **Gemma-4 abliterated (E2B, E4B, 12B)** are the best all-rounders: strong on
  Korean, Chinese and Spanish, and they read the whole page at once. The small
  ones occasionally translate a Japanese set phrase word for word (*寝言は寝て
  言え* → "Sleep what you want"). The 12B is the most accurate Gemma but does
  not fit a 6 GB GPU, so it is several times slower here.
- **Stock `gemma4:e2b`** did not refuse anything in this test and scores like
  its abliterated sibling. The abliterated build is the safer choice for
  explicit material, which this test only touches lightly.
- **Hunyuan-MT-7B abliterated** is good on Japanese, Chinese and Spanish but
  mistranslates Korean slang badly (*닥쳐, 이 개새끼야* → "Come here, you little
  dog!") and translates line by line without page context.
- **TranslateGemma (Google)** is accurate on neutral text but consistently
  tones swearing down ("idiot" for every insult, "I'm so frustrated!" for *me
  cago en todo*). Not recommended for uncut translation.
- **Built-in FuguMT / OPUS-MT** are surprisingly solid on short Korean, Chinese
  and Spanish insults and clearly worst on Japanese (6/12, including "You're
  gonna kill me!" for *ぶっ殺すぞ*). They are the offline fallback, not the goal.

## Where to get models

Every model below is a free download. "Tested" means it ran through the
benchmark above on this project; the others are listed so you know they exist.

### Tested

| Model | Download | Size | Licence |
| --- | --- | --- | --- |
| PLaMo-3 Translate 2B | `ollama pull hf.co/pfnet/plamo-3-translate-2b-GGUF:Q4_K_M` · [Hugging Face](https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF) | 1.8 GB | PLaMo Community License (free for personal and other non-commercial use; read it before commercial use) |
| Gemma-4 E2B abliterated | `ollama pull hf.co/mradermacher/Huihui-gemma-4-E2B-it-abliterated-GGUF:Q4_K_M` · [Hugging Face](https://huggingface.co/mradermacher/Huihui-gemma-4-E2B-it-abliterated-GGUF) | 3.4 GB | Apache-2.0 |
| Gemma-4 E4B abliterated | `ollama pull hf.co/mradermacher/Huihui-gemma-4-E4B-it-abliterated-GGUF:Q4_K_M` · [Hugging Face](https://huggingface.co/mradermacher/Huihui-gemma-4-E4B-it-abliterated-GGUF) | 5.3 GB | Apache-2.0 |
| Gemma-4 12B abliterated | `ollama pull hf.co/mradermacher/Huihui-gemma-4-12B-it-abliterated-GGUF:Q4_K_M` · [Hugging Face](https://huggingface.co/mradermacher/Huihui-gemma-4-12B-it-abliterated-GGUF) | 7.4 GB | Apache-2.0 |
| Hunyuan-MT-7B abliterated | `ollama pull hf.co/mradermacher/Huihui-Hunyuan-MT-7B-abliterated-GGUF:Q4_K_M` · [Hugging Face](https://huggingface.co/mradermacher/Huihui-Hunyuan-MT-7B-abliterated-GGUF) | 4.6 GB | see model card |
| TranslateGemma 4B / 12B | [4B](https://huggingface.co/mradermacher/translategemma-4b-it-GGUF) · [12B](https://huggingface.co/mradermacher/translategemma-12b-it-GGUF) | 2.5 / 7.3 GB | Gemma terms |

### Not tested here, same families

| Model | Download | Notes |
| --- | --- | --- |
| Gemma-4 abliterated, all sizes | `ollama pull huihui_ai/gemma-4-abliterated:e4b` (also `:e2b`, `:12b`, `:26b`, `:31b`) · [Ollama library](https://ollama.com/huihui_ai/gemma-4-abliterated) | The same Huihui abliterations, packaged by their author for Ollama. |
| PLaMo-3 Translate 8B / 0.8B / 31B | [8B, 5.3 GB](https://huggingface.co/pfnet/plamo-3-translate-8b-GGUF) · [0.8B, 0.6 GB](https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF) · [31B](https://huggingface.co/pfnet/plamo-3-translate-31b-GGUF) | Bigger and smaller siblings of the winner. The 8B should be better still and just fits 6 GB. |
| Qwen4-35B-A3B abliterated | `ollama pull huihui_ai/Qwen4-abliterated` · [Ollama library](https://ollama.com/huihui_ai/Qwen4-abliterated) · [Hugging Face](https://huggingface.co/huihui-ai/Huihui-Qwen4-35B-A3B-abliterated-GGUF) | Currently the most downloaded abliterated model. About 21 GB at 4-bit; needs a 24 GB GPU to be fast. |
| Qwen3.8-27B abliterated | `ollama pull huihui_ai/Qwen3.8-abliterated` · [Hugging Face](https://huggingface.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF) | For 16–24 GB GPUs. |
| Hunyuan-MT abliterated (Ollama build) | `ollama pull huihui_ai/hunyuan-mt-abliterated:7b` · [Ollama library](https://ollama.com/huihui_ai/hunyuan-mt-abliterated) | Same model as the tested one. |
| Sakura (Japanese → Chinese only) | [SakuraLLM on Hugging Face](https://huggingface.co/SakuraLLM) | The community standard for Japanese light novels and games into Chinese. CC-BY-NC-SA. |

More turn up all the time: search Hugging Face for
[`abliterated`](https://huggingface.co/models?search=abliterated&sort=downloads)
and filter by GGUF, or browse [ollama.com/search?q=abliterated](https://ollama.com/search?q=abliterated).
"Abliterated" (also "heretic", "uncensored") means the refusal behaviour was
removed from an open model; quality otherwise depends on the base model, so
prefer abliterations of recent, strong multilingual bases (Gemma-4, Qwen).

## Using a model

1. Install [Ollama](https://ollama.com) and pull a model (commands above).
2. **Desktop app** (`fukidashi`, or `npm run app` in a source checkout): nothing else to do. It starts Ollama by itself. `Translator: Automatic`
   shows the model it found.
3. **Extension**: with the desktop app running, also nothing to do. Without
   it, start Ollama so that it accepts the extension:
   `OLLAMA_ORIGINS="moz-extension://*" ollama serve`.

To force a particular model, type its name in Settings → Translator → Model
(extension) or pick it in the Translator list (app); on the command line use
`--model <name>`. Other servers work the same way through their
OpenAI-compatible API: LM Studio (port 1234), llama.cpp server (8080),
KoboldCpp (5001), text-generation-webui (5000), Jan (1337), LocalAI (8080).

Test any model yourself:

```bash
npm run bench:translators -- --models "<model name>"
```
