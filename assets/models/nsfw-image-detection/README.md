# Nudity detection model

Used by Automod's Nudity check (`src/plugins/automod/functions/images/`). It runs on the bot, so
members' images are never sent anywhere.

- Model: [Marqo/nsfw-image-detection-384](https://huggingface.co/Marqo/nsfw-image-detection-384),
  Apache-2.0 (see `LICENSE`), copyright Marqo.
- `model.onnx` is the ONNX conversion from
  [KanariKanaru/nsfw-image-detection-384-onnx](https://huggingface.co/KanariKanaru/nsfw-image-detection-384-onnx)
  at revision `8edc47eedf74b30fd379673bc202fe3b754b1538`. All 152 weight tensors were compared with
  Marqo's original file and are identical.
- SHA-256: `e9350e576608afe4b57a089ffeb0ebafa1389cdcea4882dd61df28c45f1c24d2`
- Input `input`: float32 `[1, 3, 384, 384]`, RGB, scaled to -1..1. Output `logits`: `[nsfw, safe]`.
