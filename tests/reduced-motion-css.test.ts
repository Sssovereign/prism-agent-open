import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileStyle, parse } from 'vue/compiler-sfc';

test('scoped Vue reduced-motion CSS never hides or paints the document root',()=>{
  for (const [file,markers] of [
    ['web/components/ThoughtSlider.vue',['.thought-bubbles','.thought-bubble','.thought-fill']],
    ['web/components/ResearchPanel.vue',['.research-turn.flash','.record-item.flash','.claim.flash']],
  ] as const) {
    const parsed=parse(readFileSync(file,'utf8'),{filename:file});
    assert.deepEqual(parsed.errors,[]);
    const style=parsed.descriptor.styles.find(s=>s.scoped);
    assert.ok(style,file);
    const compiled=compileStyle({filename:file,id:'data-v-motion-proof',scoped:true,source:style.content});
    assert.deepEqual(compiled.errors,[]);
    assert.doesNotMatch(compiled.code,/\[data-reduce-motion\s*=\s*["']?true["']?\s*\]\s*\{/);
    for (const marker of markers) assert.ok(compiled.code.includes('[data-reduce-motion=true] '+marker),marker);
  }
});
