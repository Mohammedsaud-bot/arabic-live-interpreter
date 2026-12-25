// فحوص للصفحة دون متصفح:
// 1) السكربت المضمّن في index.html يُترجم بلا أخطاء صياغة.
// 2) كل عنصر يطلبه السكربت عبر $('id') موجود فعلًا في الصفحة.
// 3) أزرار الميكروفون تستخدم aria-disabled لا disabled، فتبقى قابلة للنقر ليشرح الزر سبب تعطيله.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const html = readFileSync(path.join(root, 'index.html'), 'utf8');
const inlineScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');

test('السكربت المضمّن في index.html يُترجم بلا أخطاء صياغة', () => {
  assert.ok(inlineScript.length > 0, 'لم يُعثر على سكربت مضمّن في index.html');
  assert.doesNotThrow(() => new vm.Script(inlineScript, { filename: 'index.html' }));
});

test("كل عنصر يطلبه السكربت عبر $('id') موجود في الصفحة", () => {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const used = new Set([...inlineScript.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  assert.ok(used.size > 0, 'لم يُعثر على أي استدعاء لـ $()');
  assert.deepEqual([...used].filter((id) => !ids.has(id)), []);
});

test('أزرار الميكروفون لا تُعطَّل بالخاصية disabled', () => {
  assert.doesNotMatch(
    inlineScript,
    /\.disabled\s*=/,
    'استخدم aria-disabled بدل disabled حتى يظهر شرح سبب التعطيل عند النقر',
  );
});
