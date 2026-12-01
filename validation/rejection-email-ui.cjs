const fs = require('node:fs'), assert = require('node:assert/strict'), { JSDOM } = require('jsdom');

(async () => {
  const dom = new JSDOM(fs.readFileSync('dist/index.html', 'utf8'), { url: 'https://hub.example.test', runScripts: 'outside-only' });
  const w = dom.window, d = w.document;
  try {
    w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); };
    let role = 'hr', status = 'unsent';
    const apps = ['Rejected', 'Hired'].map((stage, i) => ({ id: `app-${i}`, stage, job_opening_id: 'vac', full_name: 'A & B', email: 'test@example.test' }));
    const calls = [];
    w.CAGE_BACKEND = {
      currentProfile: () => ({ id: 'staff', role }),
      adminUsers: async () => ({ users: [] }),
      loadHR: async () => ({ applications: apps, jobs: [{ id: 'vac', title: 'GIS Analyst', status: 'Closed' }], interviews: [], documents: [] }),
      recruitmentRejectionEmail: async (...args) => {
        calls.push(args);
        if (args[1] === 'send') { status = 'sent'; return { ok: true }; }
        return { status, revision: 'preview-revision', from: 'CAGE', name: 'A & B', recipient: apps[0].email, subject: 'GIS Analyst', text: 'Dear A & B,\nThank you.' };
      },
    };
    w.showToast = message => { throw Error(message); };
    w.eval(fs.readFileSync('dist/hr.js', 'utf8'));
    await w.CAGE_HR_UI.load();
    const find = sel => d.querySelector(sel), tick = () => new Promise(resolve => setImmediate(resolve));
    assert.equal(find('[data-preview-rejection]'), null);
    role = 'manager'; w.CAGE_HR_UI.render();
    assert.equal(find('[data-preview-rejection]'), null);
    role = 'admin'; w.CAGE_HR_UI.render();
    assert.equal(d.querySelectorAll('[data-preview-rejection]').length, 1);
    assert.equal(find('[data-preview-rejection]').dataset.previewRejection, 'app-0');
    find('[data-preview-rejection]').click(); await tick();
    assert.deepEqual(calls, [['app-0', 'preview']]);
    assert.equal(find('[data-rejection-recipient]').textContent, 'A & B <test@example.test>');
    assert.match(find('[data-rejection-message]').value, /Dear A & B/);
    find('[data-rejection-close]').click();
    assert.equal(calls.length, 1, 'Closing a preview must not send');
    find('[data-preview-rejection]').click(); await tick();
    find('[data-rejection-send]').click(); find('[data-rejection-send]').click(); await tick();
    assert.deepEqual(calls.at(-1), ['app-0', 'send', 'preview-revision']);
    assert.equal(calls.filter(x => x[1] === 'send').length, 1);
    assert.match(find('[data-rejection-status]').textContent, /sent/);
    find('[data-rejection-close]').click();
    find('[data-preview-rejection]').click(); await tick();
    assert(find('[data-rejection-send]').disabled);
    assert.match(find('[data-rejection-status]').textContent, /already been emailed/);
    w.dispatchEvent(new w.Event('cage:session-ended'));
    assert.equal(find('[data-rejection-message]').value, '');
    console.log('PASS: admin-only per-application preview, cancellation, confirmation, duplicate click protection and sent state.');
  } finally { dom.window.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
