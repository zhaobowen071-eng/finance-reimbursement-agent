import argparse
import json
from pathlib import Path
import time
import mlx.core as mx
from mlx_lm import load, generate
from mlx_lm.sample_utils import make_sampler

parser = argparse.ArgumentParser()
parser.add_argument('--adapter')
parser.add_argument('--output', required=True)
parser.add_argument('--data', default='agent/training/data-v2')
parser.add_argument('--split', default='test')
parser.add_argument('--limit', type=int, default=100)
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
mx.set_memory_limit(12 * 1024**3)
model, tokenizer = load(str(root/'agent/model/base'), adapter_path=args.adapter)
data = [json.loads(line) for line in (root/args.data/f'{args.split}.jsonl').read_text().splitlines()]
cases = json.loads((root/args.data/f'{args.split}-cases.json').read_text())
rows = []
for sample, case in zip(data[:args.limit], cases[:args.limit]):
    prompt = tokenizer.apply_chat_template(sample['messages'][:-1], tokenize=False, add_generation_prompt=True, enable_thinking=False)
    started = time.monotonic()
    raw = generate(model, tokenizer, prompt=prompt, max_tokens=96, sampler=make_sampler(temp=0), verbose=False)
    try:
        reply = json.loads(raw.strip().removeprefix('```json').removesuffix('```').strip())
        correct = reply.get('tool') in case['acceptableTools'] and reply.get('args') == {}
    except (ValueError, AttributeError):
        correct = False
    rows.append({'caseId':case['caseId'],'correct':correct,'expected':case['acceptableTools'],'actual':raw,'elapsedSeconds':time.monotonic()-started})
    output = {'benchmark':'独立单据状态下的工具选择，非完整业务任务成功率', 'adapter':args.adapter,
              'count':len(rows),'accuracy':sum(r['correct'] for r in rows)/len(rows),'cloudCalls':0,'peakBytes':mx.get_peak_memory(),'rows':rows}
    Path(args.output).write_text(json.dumps(output,ensure_ascii=False,indent=2))
    print(f"{len(rows)}/{min(args.limit,len(data))} accuracy={output['accuracy']:.3f}",flush=True)
    mx.clear_cache()
