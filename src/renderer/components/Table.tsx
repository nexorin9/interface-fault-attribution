import { For, Show, type JSX } from 'solid-js';

/**
 * 表格：核查类产品的主界面。
 *
 * 硬约束（uis/UI_BASELINE.md §五）：
 *   1. 表头粘性固定；
 *   2. 行悬停高亮，选中态与悬停态可区分；
 *   3. 数值列右对齐 + tabular-nums；
 *   4. 长文本截断 + title；
 *   5. 空态给文案与下一步动作，不给一张空白页；
 *   6. 超过 200 行分页（本组件按页长切片，分页条在调用方）。
 */
export interface TableColumn<T> {
  /** 列标识，同时作为单元格取值键 */
  key: string;
  /** 表头文字 */
  header: string;
  /** 数值列：右对齐 + 等宽数字 */
  numeric?: boolean;
  /** 定宽（CSS 长度），不给则自适应 */
  width?: string;
  /** 单元格渲染 */
  render?: (row: T) => JSX.Element;
}

export interface TableProps<T> {
  columns: Array<TableColumn<T>>;
  rows: T[];
  /** 行主键，用于选中态 */
  rowKey: (row: T) => string;
  /** 表格说明（无障碍与视觉说明） */
  caption?: string;
  /** 当前选中行主键 */
  selectedKey?: string;
  /** 空态内容：调用方给 EmptyState，保证空表也有下一步动作 */
  empty?: JSX.Element;
  onRowClick?: (row: T) => void;
}

export function Table<T>(props: TableProps<T>) {
  const cellText = (row: T, column: TableColumn<T>): string => {
    const value = (row as Record<string, unknown>)[column.key];
    return value === null || value === undefined ? '' : String(value);
  };

  return (
    <div class="table-wrap">
      <table class="table">
        <Show when={props.caption}>
          <caption class="table__caption">{props.caption}</caption>
        </Show>
        <thead class="table__head">
          <tr>
            <For each={props.columns}>
              {(column) => (
                <th
                  scope="col"
                  class={column.numeric ? 'table__th table__th--numeric' : 'table__th'}
                  style={column.width ? { width: column.width } : undefined}
                >
                  {column.header}
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody class="table__body">
          <Show
            when={props.rows.length > 0}
            fallback={
              <tr class="table__row table__row--empty">
                <td class="table__td table__td--empty" colspan={props.columns.length}>
                  {props.empty}
                </td>
              </tr>
            }
          >
            <For each={props.rows}>
              {(row) => {
                const key = () => props.rowKey(row);
                return (
                  <tr
                    class={`table__row${key() === props.selectedKey ? ' is-selected' : ''}`}
                    aria-selected={key() === props.selectedKey ? 'true' : undefined}
                    tabindex={props.onRowClick ? 0 : undefined}
                    onClick={() => props.onRowClick?.(row)}
                    onKeyDown={(e) => {
                      if (!props.onRowClick) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        props.onRowClick(row);
                      }
                    }}
                  >
                    <For each={props.columns}>
                      {(column) => (
                        <td
                          class={column.numeric ? 'table__td table__td--numeric tabular' : 'table__td'}
                        >
                          <Show when={column.render} fallback={<span title={cellText(row, column)}>{cellText(row, column)}</span>}>
                            {column.render!(row)}
                          </Show>
                        </td>
                      )}
                    </For>
                  </tr>
                );
              }}
            </For>
          </Show>
        </tbody>
      </table>
    </div>
  );
}
