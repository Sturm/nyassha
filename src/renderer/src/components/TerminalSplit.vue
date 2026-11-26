<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  activate,
  currentTheme,
  focusedSession,
  layoutRects,
  state,
  type PaneNode,
  type Rect,
  type Tab
} from '../state'
import TerminalTab from './TerminalTab.vue'
import SidePanel from './SidePanel.vue'

/**
 * A terminal tab: its split panes side by side, plus the side panel for the focused one.
 * Panes are laid out flat and absolutely positioned, so splitting or closing a pane
 * never remounts the other terminals (which would reopen their sessions).
 */
const props = defineProps<{ tab: Tab; active: boolean }>()

const area = ref<HTMLDivElement>()
const panes = computed(() => props.tab.panes ?? [])
const focused = computed(() => focusedSession(props.tab))
const rects = computed(() => (props.tab.layout ? layoutRects(props.tab.layout) : new Map<string, Rect>()))

type Split = Extract<PaneNode, { type: 'split' }>

const dividers = computed(() => {
  const out: { split: Split; index: number; style: Record<string, string> }[] = []
  const walk = (node: PaneNode): void => {
    if (node.type !== 'split') return
    const r = rects.value.get(node.id)!
    let offset = 0
    node.sizes.slice(0, -1).forEach((size, index) => {
      offset += size
      const style =
        node.dir === 'row'
          ? { left: pct(r.x + offset * r.w), top: pct(r.y), height: pct(r.h) }
          : { top: pct(r.y + offset * r.h), left: pct(r.x), width: pct(r.w) }
      out.push({ split: node, index, style })
    })
    node.children.forEach(walk)
  }
  if (props.tab.layout) walk(props.tab.layout)
  return out
})

function pct(n: number): string {
  return `${n * 100}%`
}

function paneStyle(id: string): Record<string, string> {
  const r = rects.value.get(id)
  return r ? { left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) } : {}
}

const dragging = ref<Split['dir'] | null>(null)

function startDrag(e: PointerEvent, split: Split, index: number): void {
  const box = area.value!.getBoundingClientRect()
  const r = rects.value.get(split.id)!
  const row = split.dir === 'row'
  const px = row ? box.width * r.w : box.height * r.h
  const start = row ? e.clientX : e.clientY
  const [a, b] = [split.sizes[index]!, split.sizes[index + 1]!]
  const min = Math.min(80 / px, (a + b) / 2)
  const target = e.currentTarget as HTMLElement
  target.setPointerCapture(e.pointerId)
  dragging.value = split.dir

  const move = (ev: PointerEvent): void => {
    const delta = ((row ? ev.clientX : ev.clientY) - start) / px
    const next = Math.min(Math.max(a + delta, min), a + b - min)
    split.sizes.splice(index, 2, next, a + b - next)
  }
  const end = (): void => {
    target.removeEventListener('pointermove', move)
    target.removeEventListener('pointerup', end)
    target.removeEventListener('pointercancel', end)
    dragging.value = null
    state.termFocus++
  }
  target.addEventListener('pointermove', move)
  target.addEventListener('pointerup', end)
  target.addEventListener('pointercancel', end)
}

/** Double-click on a divider evens out the two panes around it. */
function resetSizes(split: Split, index: number): void {
  const total = split.sizes[index]! + split.sizes[index + 1]!
  split.sizes.splice(index, 2, total / 2, total / 2)
}
</script>

<template>
  <div v-show="active" class="term-tab split-tab" :style="{ background: currentTheme.terminal.background }">
    <div ref="area" class="split-area" :class="{ dragging, multi: panes.length > 1 }">
      <div
        v-for="pane in panes"
        :key="pane.id"
        class="split-pane"
        :class="{ focused: pane.id === focused.id }"
        :style="paneStyle(pane.id)"
        @focusin="activate(pane.id)"
        @mousedown="activate(pane.id)"
      >
        <TerminalTab :tab="pane" :active="active && pane.id === focused.id" />
      </div>
      <div
        v-for="d in dividers"
        :key="`${d.split.id}:${d.index}`"
        class="split-divider"
        :class="d.split.dir"
        :style="d.style"
        @pointerdown.prevent="startDrag($event, d.split, d.index)"
        @dblclick="resetSizes(d.split, d.index)"
      />
    </div>
    <SidePanel v-if="state.sidePanel" :tab-id="focused.id" :host-id="focused.hostId" />
  </div>
</template>
