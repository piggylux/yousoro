<script lang="ts">
  import { imageFallback } from '#lib/image-fallback.js';

  let {
    name,
    avatarUrl,
    size = 32,
    ring,
  }: {
    id: number;
    name: string;
    avatarUrl: string | null;
    size?: number;
    /** The colour behind an avatar laid over another, for a ring that sets the two apart */
    ring?: string;
  } = $props();
  let failed = $state(false);
  $effect(() => {
    void avatarUrl;
    failed = false;
  });
</script>

<span
  class="avatar"
  class:ringed={ring}
  style={`--avatar-size: ${size}px`}
  style:--avatar-ring={ring}
  aria-hidden="true"
>
  {#if avatarUrl && !failed}
    <img src={avatarUrl} alt="" loading="lazy" {@attach imageFallback(() => (failed = true))} />
  {:else}
    <span>{name.charAt(0).toUpperCase()}</span>
  {/if}
</span>

<style>
  .avatar {
    display: inline-grid;
    place-items: center;
    width: var(--avatar-size);
    height: var(--avatar-size);
    flex: none;
    border-radius: 50%;
    overflow: hidden;
    background: var(--you-blue-pale);
    color: var(--you-blue);
    box-shadow: inset 0 0 0 1px var(--border-subtle);
  }
  /* 2px around a small avatar, 3px around a large one */
  .ringed {
    --avatar-ring-width: clamp(2px, calc(var(--avatar-size) / 18), 3px);
    box-shadow:
      0 0 0 var(--avatar-ring-width) var(--avatar-ring),
      inset 0 0 0 1px var(--border-subtle);
  }
  /* Forced colours drop shadows, so an outline keeps the two avatars apart */
  @media (forced-colors: active) {
    .ringed {
      outline: var(--avatar-ring-width) solid Canvas;
    }
  }
  span > span {
    font-size: calc(var(--avatar-size) * 0.38);
    font-weight: 800;
    line-height: 1;
  }
  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
</style>
