/**
 * Unit tests for `useSignedInUser`, the browser-side session lookup that lets
 * the marketing pages stay static.
 *
 * What matters: components mounted together share one request, but the
 * answer is never kept, so a later page or a refocused tab sees a sign-in
 * or sign-out made in another tab.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useSignedInUser } from "../useSignedInUser";

function sessionResponse(body: unknown) {
  return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
}

const signedIn = { user: { id: "user-1", name: "Test" } };

describe("useSignedInUser", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("starts loading, then reports the signed-in user", async () => {
    fetchMock.mockReturnValue(sessionResponse(signedIn));

    const { result } = renderHook(() => useSignedInUser());
    expect(result.current.status).toBe("loading");

    await waitFor(() =>
      expect(result.current).toEqual({ status: "signed-in", userId: "user-1" }),
    );
  });

  test("a null session is signed out", async () => {
    fetchMock.mockReturnValue(sessionResponse(null));

    const { result } = renderHook(() => useSignedInUser());

    await waitFor(() => expect(result.current.status).toBe("signed-out"));
  });

  test("a failed request is signed out", async () => {
    fetchMock.mockReturnValue(Promise.reject(new Error("offline")));

    const { result } = renderHook(() => useSignedInUser());

    await waitFor(() => expect(result.current.status).toBe("signed-out"));
  });

  test("disabled: no request, signed out at once", () => {
    const { result } = renderHook(() => useSignedInUser(false));

    expect(result.current.status).toBe("signed-out");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("components mounted together share one request", async () => {
    fetchMock.mockReturnValue(sessionResponse(signedIn));

    const header = renderHook(() => useSignedInUser());
    const comments = renderHook(() => useSignedInUser());

    await waitFor(() => expect(header.result.current.status).toBe("signed-in"));
    await waitFor(() => expect(comments.result.current.status).toBe("signed-in"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("a later mount asks again, so a sign-in in another tab shows up", async () => {
    fetchMock.mockReturnValueOnce(sessionResponse(null));
    const first = renderHook(() => useSignedInUser());
    await waitFor(() => expect(first.result.current.status).toBe("signed-out"));
    first.unmount();

    fetchMock.mockReturnValueOnce(sessionResponse(signedIn));
    const next = renderHook(() => useSignedInUser());

    await waitFor(() => expect(next.result.current.status).toBe("signed-in"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("the tab regaining focus asks again", async () => {
    fetchMock.mockReturnValueOnce(sessionResponse(null));
    const { result } = renderHook(() => useSignedInUser());
    await waitFor(() => expect(result.current.status).toBe("signed-out"));

    fetchMock.mockReturnValueOnce(sessionResponse(signedIn));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(result.current.status).toBe("signed-in"));
  });
});
