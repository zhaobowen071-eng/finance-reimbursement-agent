"""Encode local JSONL batches using the bundled Chinese BGE encoder."""
import sys, json
from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

# 加载本地量化 BGE 模型和分词器，使用 CPU 生成文本向量。
root = Path(__file__).resolve().parent / "model"
opts = ort.SessionOptions()
opts.intra_op_num_threads = 2
session = ort.InferenceSession(str(root / "model_quantized.onnx"), opts, providers=["CPUExecutionProvider"])
tok = Tokenizer.from_file(str(root / "tokenizer.json"))
tok.enable_padding()
tok.enable_truncation(max_length=512)
texts = json.load(sys.stdin)
result = []
for i in range(0, len(texts), 12):
    enc = tok.encode_batch(texts[i:i + 12])
    inputs = {key: np.array([getattr(x, attr) for x in enc], dtype=np.int64)
              for key, attr in [("input_ids", "ids"), ("attention_mask", "attention_mask"), ("token_type_ids", "type_ids")]}
    # 取首个 token 的向量并归一化，使点积可用于计算余弦相似度。
    vectors = session.run(None, inputs)[0][:, 0, :]
    vectors /= np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-12)
    result.extend(vectors.tolist())
json.dump(result, sys.stdout)

