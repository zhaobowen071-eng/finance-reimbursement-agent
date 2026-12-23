const examples = {
  company: ['北京出差住酒店每晚最高多少钱？', '会议包了午餐，公司的餐补怎么扣？'],
  school: ['学校派车出差，公杂费怎么核算？', '去新疆出差的伙食补助标准是多少？']
};

export function createKnowledgeView({ api, esc, shell, visible }) {
  let scopes = [], threads = [], scope = 'company', thread = null, turns = [];
  let draft = '', error = '', pending = false, request = null;

  function sourceMarkup(source) {
    const url = /^https?:\/\//i.test(source.sourceUrl || '') ? source.sourceUrl : '';
    return `<li><strong>${esc(source.title)}</strong>
      <div class="kb-source-meta">${[source.id, source.location, source.version].filter(Boolean).map(esc).join(' · ')}</div>
      <blockquote>${esc(source.text)}</blockquote>
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">查看发布来源</a>` : ''}</li>`;
  }

  function turnMarkup(turn) {
    const cites = turn.citations || [];
    return `<article class="kb-turn"><h3>${esc(turn.question)}</h3>
      <p class="kb-answer">${esc(turn.answer)}</p>
      ${cites.length ? `<details class="kb-evidence"><summary>查看依据（${cites.length}）</summary><p class="muted">${scope === 'school' ? '高校示例制度摘要' : scope === 'company' ? '本地模拟公司制度' : '本单位导入制度'} · 本次回答引用的内容</p><ol>${cites.map(sourceMarkup).join('')}</ol></details>` : ''}
      ${turn.grounded === false ? '<p class="kb-no-evidence">知识库依据不足</p>' : ''}</article>`;
  }

  function reset(nextScope) {
    scope = nextScope; thread = null; turns = []; draft = ''; error = ''; request = null;
    draw();
    document.querySelector('#kb-question')?.focus();
  }

  function draw() {
    if (!visible()) return;
    const currentScope = scopes.find(s => s.id === scope);
    if (!currentScope) return;
    const history = threads.filter(t => t.scope === scope);
    shell(`<div class="heading kb-heading"><div><h1>制度问答</h1><p class="muted">选择知识库，查询报销条款和适用条件。</p></div></div>
      <div class="kb-grid"><div class="kb-main"><section class="panel kb-conversation">
        <div class="kb-context"><label for="kb-scope">查询范围</label><select id="kb-scope" ${pending ? 'disabled' : ''}>${scopes.map(s => `<option value="${esc(s.id)}" ${s.id === scope ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}</select></div>
        <p class="kb-description">${esc(currentScope.description)}</p>
        ${turns.length ? `<div class="kb-transcript" aria-label="当前问答">${turns.map(turnMarkup).join('')}</div>` : ''}
        <form id="kb-form">
          <label for="kb-question" class="kb-question-label">${turns.length ? '继续追问' : '想查什么规定？'}</label>
          <textarea id="kb-question" name="question" rows="3" required ${pending ? 'readonly' : ''} placeholder="${esc(turns.length ? '补充条件，或就刚才的条款继续提问…' : examples[scope]?.[0] || '输入你想了解的报销问题…')}">${esc(draft)}</textarea>
          <div class="kb-send"><span role="status">${pending ? '正在本机检索制度并整理回答…' : ''}</span><button class="primary" ${pending ? 'disabled' : ''}>${pending ? '查询中…' : '发送问题'}</button></div>
          ${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
        </form>
        ${turns.length === 0 ? `<div class="kb-examples"><h2>可以这样问</h2>${(examples[scope] || []).map(q => `<button type="button" data-kb-example ${pending ? 'disabled' : ''}>${esc(q)}</button>`).join('')}</div>` : ''}
      </section></div>
      <aside class="panel kb-history"><details ${matchMedia('(min-width: 990px)').matches ? 'open' : ''}><summary>我的问答记录</summary>
        ${history.length ? `<ul>${history.map(t => `<li><button type="button" data-kb-thread="${esc(t.id)}" ${thread?.id === t.id ? 'aria-current="true"' : ''} ${pending ? 'disabled' : ''}>${esc(t.title)}</button></li>`).join('')}</ul>` : '<p class="muted">这个知识库里还没有提问。</p>'}</details>
        ${thread ? `<button id="kb-new" type="button" ${pending ? 'disabled' : ''}>新建对话</button>` : ''}
      </aside></div>`);
    const question = document.querySelector('#kb-question');
    question.oninput = () => { draft = question.value; };
    document.querySelector('#kb-scope').onchange = e => reset(e.target.value);
    document.querySelector('#kb-new')?.addEventListener('click', () => reset(scope));
    for (const b of document.querySelectorAll('[data-kb-example]')) {
      b.onclick = () => { draft = question.value = b.textContent; question.focus(); };
    }
    for (const b of document.querySelectorAll('[data-kb-thread]')) {
      b.onclick = () => openThread(b.dataset.kbThread);
    }
    document.querySelector('#kb-form').onsubmit = e => { e.preventDefault(); ask(); };
  }

  async function openThread(id) {
    if (pending) return;
    pending = true;
    try {
      const result = await api('agent/knowledge/threads/' + encodeURIComponent(id));
      thread = result.thread; turns = result.turns; scope = thread.scope;
      draft = ''; request = null; error = '';
    } catch (err) {
      error = err.message;
    } finally {
      pending = false; draw();
    }
  }

  async function ask() {
    const question = draft.trim();
    if (pending) return;
    if (!question) {
      error = '请输入问题后再发送。'; draw();
      document.querySelector('#kb-question')?.focus();
      return;
    }
    if (!request || request.question !== question) {
      request = { requestId: crypto.randomUUID(), question, scope, ...(thread && { threadId: thread.id }) };
    }
    pending = true; error = ''; draw();
    try {
      const result = await api('agent/knowledge/ask', 'POST', request);
      thread = result.thread; turns = [...turns, result.turn];
      threads = [thread, ...threads.filter(t => t.id !== thread.id)];
      draft = ''; request = null;
    } catch (err) {
      error = err.message;
    } finally {
      pending = false; draw();
      if (visible()) {
        const answer = document.querySelector('.kb-turn:last-child');
        if (error || !answer) document.querySelector('#kb-question')?.focus();
        else { answer.tabIndex = -1; answer.focus({ preventScroll: true }); answer.scrollIntoView({ block: 'nearest' }); }
      }
    }
  }

  return async function showKnowledge() {
    if (scopes.length) { draw(); return; }
    shell('<div class="heading"><h1>制度问答</h1></div><p role="status">正在打开本机知识库…</p>');
    try {
      const result = await api('agent/knowledge');
      scopes = result.scopes; threads = result.threads;
      if (!scopes.length) throw new Error('尚未找到可用的知识库。');
      if (!scopes.some(s => s.id === scope)) scope = scopes[0].id;
      draw();
    } catch (err) {
      if (!visible()) return;
      shell(`<div class="heading"><h1>制度问答</h1></div><p class="error" role="alert">${esc(err.message)}</p><button id="kb-retry">重新打开知识库</button>`);
      document.querySelector('#kb-retry').onclick = showKnowledge;
    }
  };
}
