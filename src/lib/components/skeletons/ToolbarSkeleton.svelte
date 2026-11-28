<script lang="ts">
  import Skeleton from '#lib/components/Skeleton.svelte';

  let {
    chips,
    controls = [],
  }: {
    /** The widths of the chips after the search, in order */
    chips: string[];
    /** The widths of the menus and buttons after the chips, in order */
    controls?: string[];
  } = $props();
</script>

<!-- The search and filters above a list, as ListFilters lays them out -->
<div class="toolbar">
  <span class="search"><Skeleton height="40px" /></span>
  <span class="filters">
    <span class="chips">
      {#each chips as width, index (index)}<Skeleton {width} height="40px" />{/each}
    </span>
    {#each controls as width, index (index)}<Skeleton {width} height="40px" />{/each}
  </span>
</div>

<style>
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 16px;
    margin: 0 0 32px;
    padding: 16px 0;
    border-top: 1px solid var(--border-subtle);
  }
  .search {
    display: block;
    width: 14rem;
    max-width: 100%;
  }
  .filters,
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .chips :global(*) {
    flex: none;
  }
  /*
   * On a phone the search has a row of its own, above the chips' row, which runs to the screen's
   * edges and cuts off what doesn't fit. Other controls wrap below
   */
  @media (max-width: 480px) {
    .search {
      width: 100%;
    }
    .filters {
      flex: 1 1 100%;
      min-width: 0;
    }
    .chips {
      flex: none;
      flex-wrap: nowrap;
      width: calc(100% + 2 * var(--page-gutter));
      margin-inline: calc(-1 * var(--page-gutter));
      padding-inline: var(--page-gutter);
      box-sizing: border-box;
      overflow: hidden;
    }
  }
</style>
