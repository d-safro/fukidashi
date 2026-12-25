// The models that did best in the benchmark (docs/MODELS.md) and fit a 6 GB GPU.
// `pull` is what was actually tested; all are free downloads.
export const RECOMMENDED = [
  { name: 'PLaMo-3 Translate 2B', pull: 'hf.co/pfnet/plamo-3-translate-2b-GGUF:Q4_K_M', size: '1.8 GB', why: 'best score and the best Japanese; a pure translation model that never refused or bleeped' },
  { name: 'Gemma-4 E2B abliterated', pull: 'hf.co/mradermacher/Huihui-gemma-4-E2B-it-abliterated-GGUF:Q4_K_M', size: '3.4 GB', why: 'abliterated general model, reads the whole page as context, fast' },
  { name: 'Gemma-4 E4B abliterated', pull: 'hf.co/mradermacher/Huihui-gemma-4-E4B-it-abliterated-GGUF:Q4_K_M', size: '5.3 GB', why: 'larger sibling; fills a 6 GB GPU' },
];
