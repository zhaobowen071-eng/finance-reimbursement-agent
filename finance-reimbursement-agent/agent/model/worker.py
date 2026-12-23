"""Local MLX inference worker. JSON lines on stdout, diagnostics on stderr."""
import contextlib
import json
import os
from pathlib import Path
import sys
import time

ROOT = Path(__file__).resolve().parent
with contextlib.redirect_stdout(sys.stderr):
    import mlx.core as mx
    from mlx_lm import load, generate
    from mlx_lm.sample_utils import make_sampler

    mx.set_memory_limit(12 * 1024**3)
    # 环境变量优先，否则加载当前选中的 LoRA 适配权重。
    adapter = os.environ.get('AGENT_ADAPTER')
    if adapter is None:
        active = ROOT / 'active.json'
        adapter = json.loads(active.read_text())['adapter'] if active.exists() else None
    if adapter and not Path(adapter).is_absolute():
        adapter = str(ROOT.parent.parent / adapter)
    model, tokenizer = load(str(ROOT / 'base'), adapter_path=adapter or None)

print(json.dumps({'ready': True, 'adapter': bool(adapter)}), flush=True)
for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        start = time.monotonic()
        messages = request['messages']
        prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
        if len(tokenizer.encode(prompt)) > 6000:
            raise ValueError('任务上下文超过本地模型预算')
        # 限定选项时比较候选 token 分数；普通请求则生成完整文本。
        choices = request.get('choices')
        with contextlib.redirect_stdout(sys.stderr):
            if choices:
                choice_tokens = [tokenizer.encode(letter, add_special_tokens=False) for letter in choices]
                if not all(len(ids) == 1 for ids in choice_tokens):
                    raise ValueError('工具选择字母需要单个 token')
                indexes = mx.array([ids[0] for ids in choice_tokens])
                prompt_ids = mx.array(tokenizer.encode(prompt))
                scores = model(prompt_ids[None, :])[0, -1, indexes]
                result = choices[int(mx.argmax(scores).item())]
            else:
                result = generate(model, tokenizer, prompt=prompt, max_tokens=request.get('maxTokens', 192),
                                  sampler=make_sampler(temp=0), verbose=False)
        print(json.dumps({'id': request['id'], 'text': result, 'elapsedMs': round((time.monotonic()-start)*1000),
                          'adapter': bool(adapter), 'peakBytes': mx.get_peak_memory()}, ensure_ascii=False), flush=True)
        mx.clear_cache()
    except Exception as exc:
        print(json.dumps({'id': request.get('id'), 'error': str(exc)}, ensure_ascii=False), flush=True)
