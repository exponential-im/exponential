import { afterEach, describe, expect, test, vi } from "vitest";
import { render } from "~/test/test-utils";

const useEditorMock = vi.hoisted(() => vi.fn(() => null));

vi.mock("@tiptap/react", () => ({
  BubbleMenu: () => null,
  EditorContent: () => null,
  useEditor: useEditorMock,
}));

import { RichDocEditor } from "../RichDocEditor";
import { CACHE_REFRESH_META } from "~/lib/prd/cache-refresh";

describe("RichDocEditor", () => {
  test("uses the semantic theme text color instead of forcing dark-mode prose", () => {
    render(
      <RichDocEditor
        initialDoc={{ type: "doc", content: [{ type: "paragraph" }] }}
        initialMarkdown={null}
        onSave={vi.fn()}
      />,
    );

    const options = useEditorMock.mock.calls[0]?.[0];
    const className = options?.editorProps?.attributes?.class;

    expect(className).toContain("text-text-primary");
    expect(className).not.toContain("prose-invert");
  });

  describe("autosave", () => {
    afterEach(() => {
      vi.useRealTimers();
      useEditorMock.mockClear();
    });

    function mountAndGetOnUpdate() {
      render(
        <RichDocEditor
          editable
          initialDoc={{ type: "doc", content: [{ type: "paragraph" }] }}
          initialMarkdown={null}
          onSave={vi.fn()}
        />,
      );
      const options = useEditorMock.mock.calls.at(-1)?.[0] as unknown as {
        onUpdate: (props: unknown) => void;
      };
      return options.onUpdate;
    }

    function transaction(meta: Record<string, unknown>) {
      const doc = { toJSON: () => ({ type: "doc", content: [] }) };
      return { getMeta: (key: string) => meta[key], before: doc };
    }

    const editor = { getJSON: () => ({ type: "doc", content: [] }) };

    test("a real edit schedules the debounced save", () => {
      vi.useFakeTimers();
      const onUpdate = mountAndGetOnUpdate();
      const before = vi.getTimerCount();
      onUpdate({ editor, transaction: transaction({}) });
      expect(vi.getTimerCount()).toBe(before + 1);
    });

    test("a cache-refresh attribute write does not schedule a save", () => {
      vi.useFakeTimers();
      const onUpdate = mountAndGetOnUpdate();
      const before = vi.getTimerCount();
      onUpdate({ editor, transaction: transaction({ [CACHE_REFRESH_META]: true }) });
      expect(vi.getTimerCount()).toBe(before);
    });
  });
});
