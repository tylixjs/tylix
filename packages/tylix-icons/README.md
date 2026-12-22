# tylix-icons

571 icons (24×24), each as an outline (stroke 1.5, round caps) and filled, for
every Tylix frontend.
Every new Tylix app already depends on it, so you don't need another icon
package.

## Usage

Native Tylix (`.tyx`):

```
page Dashboard

import { IconPlus, IconTrash } from "tylix-icons"

template
  <button onclick="{{ createPost() }}">
    <IconPlus class="w-4 h-4" /> New Post
  </button>
```

React:

```jsx
import { IconBell } from 'tylix-icons/react'

<IconBell />
<IconBell size={16} className="text-rose-500" title="Notifications" />
```

Vue:

```vue
<script setup>
import { IconBell } from 'tylix-icons/vue'
</script>

<template>
  <IconBell class="w-4 h-4 text-rose-500" />
</template>
```

Svelte:

```svelte
<script>
  import { IconBell } from 'tylix-icons/svelte'
</script>

<IconBell class="w-4 h-4 text-rose-500" />
```

Angular (list the icons in the component's `imports`):

```ts
import { IconBell } from 'tylix-icons/angular'

@Component({
  imports: [IconBell],
  template: `<icon-bell class="w-4 h-4 text-rose-500" />`,
})
```

## Filled icons

Every icon has a filled form with `Solid` after its name: `IconBellSolid`,
`<icon-bell-solid />` in Angular. Use them for what is active or selected.

```jsx
{liked ? <IconHeartSolid className="text-rose-500" /> : <IconHeart />}
```

An icon that has nothing to fill, such as an arrow, is drawn bolder.
`strokeWidth` has no effect on filled icons.

## Finding an icon

```sh
npx tylix icons delete      # IconTrash, IconX, IconBackspace, …
npx tylix icons user --all
```

The search knows the names and what icons are commonly used for. In code:

```js
import { searchIcons } from 'tylix-icons/data/search'
searchIcons('money', { limit: 5 }) // ['MobileMoney', 'Banknote', …]
```

## One icon, one entry point

`import { IconBell } from 'tylix-icons/react'` is all a build needs: the icons
you don't use are dropped. A tool that doesn't drop them (a dev server that
loads whole modules, server code without a build) can import a single file:

```js
import { IconBell } from 'tylix-icons/react/IconBell' // also vue, svelte, angular
```

## A sprite

```sh
npx tylix icons --sprite Bell,Trash,StarSolid   # writes public/icons.svg
```

```html
<svg class="w-5 h-5"><use href="/icons.svg#Bell" /></svg>
```

This is for HTML that isn't compressed, or that you keep as text. On a table
with 500 icons a sprite makes the HTML 17% smaller, but once compressed the size
is the same (2.7 KB), and the sprite is one more request. With compression on,
which is the default, use the components.

## Props

| Prop          | Default | |
| ------------- | ------- | --- |
| `size`        | 20 (Angular: 1.25rem) | width and height; classes such as `w-4 h-4` override it |
| `strokeWidth` | 1.5 | outline icons only |
| `title`       | none | names the icon for screen readers; without it the icon is decorative (`aria-hidden`) |

Icons draw with `currentColor`, so text colour classes colour them. Other
attributes (`class`, `style`, `onClick` …) go to the `<svg>`.

Each icon is its own module or a pure call, so a bundle only contains the
icons it imports.

## Adding or changing icons

Icons live in `src/icons.json`, one line of SVG markup each, drawn on a
24×24 grid (`path`, `circle`, `rect`, `line`, `polyline`, `polygon` and
`ellipse`; the round caps, stroke and size come from the wrapper). Nothing
else is accepted: no scripts, links, styles or event handlers. After editing it:

```sh
npm install --no-save pathkit-wasm svgo
npm run solid      # computes the filled forms, src/solid.json
npm run generate   # rewrites icons/, react/, vue/, svelte/, angular/, data/
npm test
```

Look at the filled form of a new icon. When its outline has a gap, or a shape
should stay open, say so in `src/solid-rules.json`. `src/words.json` holds the
words the search knows besides the names.

`tylix-icons/data` exports the raw markup (`icons`, `solidIcons`), for building
your own wrapper.
