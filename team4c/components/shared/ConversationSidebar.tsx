"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { MessageSquarePlus, MessagesSquare, PanelLeftClose, PanelLeftOpen, AlertCircle, Loader2, Pencil, Trash2 } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/shared/EmptyState";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { toast } from "@/store/useToastStore";
import { useAppStore } from "@/store/appStore";
import { validateConversationTitle } from "@/lib/validation";
import { deleteConversationDraft } from "@/lib/composerDrafts";

interface ConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

interface ConversationsResponse {
  conversations: ConversationSummary[];
  nextCursor: string | null;
}

type ConversationPages = InfiniteData<ConversationsResponse, string | null>;

/**
 * Task 16 — the loaded pages as one list, in server order (updatedAt desc, _id desc). A conversation
 * that appears in more than one page (it moved between page requests because it received a message,
 * or a cursor was rejected and page 1 came back) is shown once, at its first (newest) position.
 */
export function flattenConversationPages(pages: readonly ConversationsResponse[] | undefined): ConversationSummary[] {
  const seen = new Set<string>();
  const list: ConversationSummary[] = [];
  for (const page of pages ?? []) {
    for (const conversation of page.conversations) {
      if (seen.has(conversation.id)) continue;
      seen.add(conversation.id);
      list.push(conversation);
    }
  }
  return list;
}

/** Applies `update` to every loaded page (rename / delete keep all pages consistent). */
function mapPages(
  data: ConversationPages | undefined,
  update: (conversations: ConversationSummary[]) => ConversationSummary[]
): ConversationPages | undefined {
  if (!data) return data;
  return { ...data, pages: data.pages.map((page) => ({ ...page, conversations: update(page.conversations) })) };
}

function formatUpdatedAt(iso: string): string {
  const date = new Date(iso);
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * Conversation sidebar — persistent chat history, Step 5.
 *
 * Lists conversations via the Step 3 endpoint (`GET
 * /api/workspaces/[id]/conversations`, already sorted `updatedAt` desc —
 * this component does not re-sort). Read-only for now: clicking a row does
 * nothing (Step 6) — see hooks/useChatStream.ts / hooks/
 * useConversationMessages.ts for how selecting a row here actually
 * restores that conversation's messages into ChatPanel. This component
 * itself does no restoration work; it only sets which conversation is
 * active, via the same existing store action selection below uses.
 *

 * "New Chat" reuses the EXISTING conversation-creation flow rather than
 * calling the create endpoint itself: `clearActiveConversation()`
 * (store/appStore.ts, already existed, previously unused by any
 * component) resets `chat.activeConversationId`, which is exactly the
 * condition `hooks/useActiveConversation.ts`'s effect already watches for
 * to POST a fresh conversation — the same code path that already runs on
 * a first workspace visit today. No new fetch logic is introduced here.
 * That hook's own `creationInFlightForRef` guard already prevents a
 * duplicate POST if this is triggered rapidly/repeatedly.
 *
 * Collapse state reuses the existing, previously-unconsumed
 * `ui.sidebarOpen`/`toggleSidebar` store fields (store/appStore.ts) rather
 * than introducing new local/global state for the same concept.
 */
export function ConversationSidebar({ workspaceId }: { workspaceId: string }) {
  const sidebarOpen = useAppStore((state) => state.ui.sidebarOpen);
  const toggleSidebar = useAppStore((state) => state.toggleSidebar);
  const setSidebarOpen = useAppStore((state) => state.setSidebarOpen);
  const activeConversationId = useAppStore((state) => state.chat.activeConversationId);
  const queryClient = useQueryClient();
  const [pendingDelete, setPendingDelete] = useState<ConversationSummary | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  // Task 14 — rename dialog state. `renameInFlightRef` blocks a second request even before React has
  // re-rendered the disabled Save button (double click, Enter pressed twice).
  const [pendingRename, setPendingRename] = useState<ConversationSummary | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const renameInFlightRef = useRef(false);

  // MVP polish pass: `sidebarOpen` defaults to `true` (store/appStore.ts)
  // for every viewport -- fine on desktop, but confirmed live to leave
  // this expanded, fixed-width (`w-56`) rail and ChatPanel squeezed into
  // an unreadable two-column split on a real mobile viewport (375px),
  // with no page-level overflow to signal anything was wrong. Reusing
  // the EXISTING collapse mechanism (already has its own show/hide
  // toggle button, already tested) rather than adding a second one:
  // collapse it once, on mount, only when the viewport is already
  // narrow.
  //
  // Deliberately one-directional (collapse only, never force-expand):
  // `ui.sidebarOpen` is persisted to localStorage (this store's own
  // `partialize`), and an existing, intentional contract (see the
  // "collapse / responsive behavior" describe block below) already
  // relies on a manually-collapsed sidebar staying collapsed across a
  // reload, on any viewport -- an earlier version of this effect that
  // also force-expanded on a wide viewport broke exactly that contract,
  // since it cannot distinguish "collapsed because a previous mount on
  // a narrow viewport did this" from "collapsed because the user chose
  // to." One-directional avoids needing that distinction: it only ever
  // acts on the untouched default (`true`), never overrides a `false`
  // it did not just set itself, and never runs on the server (window is
  // unavailable during SSR).
  useEffect(() => {
    if (typeof window !== "undefined" && window.innerWidth < 640) {
      setSidebarOpen(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Task 16 — history pagination. Reuses the list endpoint's existing cursor pagination
   * (`GET /api/workspaces/[id]/conversations?cursor=…`, ordered updatedAt desc with an _id tie-breaker,
   * default page size 30 — unchanged). The first page is fetched exactly as before (no cursor);
   * "Load older conversations" appends the next page using the server-issued `nextCursor`. The query
   * key is the same one rename/delete/useChatStream already invalidate, so an invalidation re-fetches
   * every loaded page in order (fresh cursors), never just page 1.
   */
  const {
    data,
    isLoading,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
  } = useInfiniteQuery<ConversationsResponse, Error, ConversationPages, readonly unknown[], string | null>({
    queryKey: ["conversations", workspaceId],
    queryFn: async ({ pageParam }) => {
      const query = pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : "";
      const response = await fetch(`/api/workspaces/${workspaceId}/conversations${query}`);
      if (!response.ok) {
        throw new Error("Unable to load conversations.");
      }
      return response.json();
    },
    initialPageParam: null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 10_000,
  });

  const conversations = useMemo(() => flattenConversationPages(data?.pages), [data]);
  // A failed "load more" leaves the already-loaded list in place; only a failure with nothing loaded
  // shows the full error state.
  const initialLoadFailed = !data && !isLoading;

  // Row buttons by conversation id, so focus can move to the first newly loaded row (otherwise the
  // Load more button can disappear from under keyboard focus at the end of the history).
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusIdRef = useRef<string | null>(null);
  useEffect(() => {
    const id = pendingFocusIdRef.current;
    const element = id ? rowRefs.current.get(id) : undefined;
    if (element) {
      element.focus();
      pendingFocusIdRef.current = null;
    }
  }, [conversations]);

  async function handleLoadMore() {
    // Never two page requests at once: the button is disabled while loading, and `cancelRefetch: false`
    // makes any extra call while one is in flight a no-op instead of restarting it.
    if (isFetchingNextPage || !hasNextPage) return;
    const knownIds = new Set(conversations.map((c) => c.id));
    const result = await fetchNextPage({ cancelRefetch: false });
    if (result.isError) return;
    const firstNew = flattenConversationPages(result.data?.pages).find((c) => !knownIds.has(c.id));
    if (!firstNew) return;
    // Focus now if the new row is already rendered, otherwise as soon as it is (effect above).
    const element = rowRefs.current.get(firstNew.id);
    if (element) element.focus();
    else pendingFocusIdRef.current = firstNew.id;
  }

  // Refetch when the active conversation changes (New Chat, or the
  // existing auto-create-on-visit flow) so a freshly created conversation
  // appears without a manual reload. Only reacts to identity changes, not
  // on every render, so this does not cause repeated/duplicate requests.
  useEffect(() => {
    if (activeConversationId) {
      void refetch();
    }
  }, [activeConversationId, refetch]);

  function handleNewChat() {
    useAppStore.getState().clearActiveConversation();
  }

  /**
   * Step 5 — individual conversation deletion.
   *
   * If the deleted conversation was the active one, `clearActiveConversation()`
   * is the SAME existing action "New chat" already uses — it puts the
   * store back into "no active conversation for this workspace" state,
   * which `hooks/useActiveConversation.ts`'s own Step 4 adopt-or-create
   * logic then resolves on its own (adopting another existing empty
   * conversation, or creating a fresh one). No new selection logic is
   * introduced here.
   */
  async function handleConfirmDelete() {
    if (!pendingDelete) return;
    const { id, title } = pendingDelete;
    setIsDeleting(true);

    try {
      const response = await fetch(`/api/conversations/${id}?workspaceId=${workspaceId}`, {
        method: "DELETE",
      });

      if (!response.ok) {
        toast({
          title: "Couldn't delete conversation",
          description: "Please try again.",
          variant: "destructive",
        });
        return;
      }

      // Task 15 — the deleted conversation's unsent draft goes with it (and cannot be re-saved later).
      const userId = useAppStore.getState().session?.userId;
      if (userId) {
        deleteConversationDraft({ userId, workspaceId }, id);
      }

      if (id === activeConversationId) {
        useAppStore.getState().clearActiveConversation();
      }

      // Task 16 — removed from every loaded page at once, then re-synced with the server.
      queryClient.setQueryData<ConversationPages>(["conversations", workspaceId], (previous) =>
        mapPages(previous, (list) => list.filter((c) => c.id !== id))
      );
      await queryClient.invalidateQueries({ queryKey: ["conversations", workspaceId] });
      toast({ title: "Conversation deleted", description: title });
    } catch {
      toast({
        title: "Couldn't delete conversation",
        description: "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsDeleting(false);
      setPendingDelete(null);
    }
  }

  function openRename(conversation: ConversationSummary) {
    setPendingRename(conversation);
    setRenameValue(conversation.title);
    setRenameError(null);
  }

  function closeRename() {
    if (renameInFlightRef.current) return; // never abandon an in-flight save mid-way
    setPendingRename(null);
    setRenameError(null);
  }

  /**
   * Task 14 — rename. Not optimistic: the list keeps the previous title until the server confirms, so a
   * failure leaves nothing to roll back. On success the cached list is updated in place (immediate),
   * then invalidated so it re-syncs with the server.
   */
  async function handleRenameSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pendingRename || renameInFlightRef.current) return;

    const validation = validateConversationTitle(renameValue);
    if (!validation.valid || validation.title === undefined) {
      setRenameError(validation.error ?? "Enter a valid title.");
      return;
    }
    if (validation.title === pendingRename.title) {
      setPendingRename(null); // nothing changed: no request
      return;
    }

    const { id } = pendingRename;
    renameInFlightRef.current = true;
    setIsRenaming(true);
    setRenameError(null);

    try {
      const response = await fetch(`/api/conversations/${id}?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: validation.title }),
      });
      const data: { title?: unknown; error?: unknown } | null = await response.json().catch(() => null);

      if (!response.ok || typeof data?.title !== "string") {
        if (response.status === 404) {
          setRenameError("This conversation no longer exists. It may have been deleted.");
          void queryClient.invalidateQueries({ queryKey: ["conversations", workspaceId] });
        } else if (response.status === 400 && typeof data?.error === "string") {
          setRenameError(data.error);
        } else {
          setRenameError("Couldn't rename this conversation. Please try again.");
        }
        return;
      }

      const savedTitle = data.title;
      // Task 16: whichever loaded page holds it.
      queryClient.setQueryData<ConversationPages>(["conversations", workspaceId], (previous) =>
        mapPages(previous, (list) => list.map((c) => (c.id === id ? { ...c, title: savedTitle } : c)))
      );
      void queryClient.invalidateQueries({ queryKey: ["conversations", workspaceId] });
      setPendingRename(null);
      toast({ title: "Conversation renamed", description: savedTitle, variant: "success" });
    } catch {
      setRenameError("Couldn't rename this conversation. Check your connection and try again.");
    } finally {
      renameInFlightRef.current = false;
      setIsRenaming(false);
    }
  }

  // Persistent chat history (Step 6) — the ONLY thing selecting a row
  // does: set the existing activeConversationId/activeConversationWorkspaceId
  // store fields directly (the same setter useActiveConversation itself
  // calls after creating a new conversation). Setting an id that already
  // exists means useActiveConversation's own effect condition
  // (`activeConversationWorkspaceId === workspaceId && activeConversationId`)
  // is already satisfied, so it does NOT create another conversation —
  // restoration itself is entirely useChatStream/useConversationMessages'
  // responsibility, reacting to this same store value.
  function handleSelectConversation(conversationId: string) {
    if (conversationId === activeConversationId) {
      return;
    }
    useAppStore.getState().setActiveConversation(conversationId, workspaceId);
  }

  if (!sidebarOpen) {
    return (
      <div className="flex w-10 shrink-0 flex-col items-center border-r border-border/70 bg-card/30 py-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={toggleSidebar}
          aria-label="Show conversation history"
          title="Show conversation history"
        >
          <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    );
  }

  return (
    <div className="flex w-56 shrink-0 flex-col border-r border-border/70 bg-card/30">
      <div className="flex items-center justify-between gap-1 border-b border-border/60 px-2 py-2">
        <Button type="button" variant="ghost" size="sm" className="flex-1 justify-start gap-1.5" onClick={handleNewChat}>
          <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
          New chat
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={toggleSidebar}
          aria-label="Hide conversation history"
          title="Hide conversation history"
        >
          <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>

      {/* Task 7: role="region" makes the existing aria-label valid (axe: aria-prohibited-attr on a plain div). */}
      <div
        className="flex-1 overflow-y-auto p-2"
        role="region"
        aria-label="Conversation history"
        aria-busy={isLoading || isFetchingNextPage ? true : undefined}
      >
        {isLoading ? (
          <div className="flex flex-col gap-2 p-1">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-3/4" />
          </div>
        ) : initialLoadFailed ? (
          <EmptyState
            icon={AlertCircle}
            title="Couldn't load history"
            description="Your current chat still works — try again shortly."
            compact
            className="border-none"
          />
        ) : conversations.length === 0 ? (
          <EmptyState
            icon={MessagesSquare}
            title="No conversations yet"
            description="Start a chat to see it here."
            compact
            className="border-none"
          />
        ) : (
          <>
            {/* Task 16 accessibility: each item = one selection button + two always-visible, labelled action
                buttons (siblings, never nested), so they work without hover (touch, keyboard, zoom) and
                Tab order is row -> Rename -> Delete -> next row. */}
            <ul className="flex flex-col gap-1">
              {conversations.map((conversation) => {
                const isActive = conversation.id === activeConversationId;
                return (
                  <li key={conversation.id} className="relative">
                    <button
                      type="button"
                      ref={(element) => {
                        if (element) rowRefs.current.set(conversation.id, element);
                        else rowRefs.current.delete(conversation.id);
                      }}
                      onClick={() => handleSelectConversation(conversation.id)}
                      aria-current={isActive ? "true" : undefined}
                      className={cn(
                        "w-full rounded-md py-2 pl-2.5 pr-16 text-left text-sm transition-colors duration-[var(--duration-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
                        isActive
                          ? "bg-sidebar-accent text-sidebar-accent-foreground"
                          : "text-muted-foreground hover:bg-sidebar-accent/60"
                      )}
                      title={conversation.title}
                    >
                      <p className="truncate font-medium text-foreground">{conversation.title}</p>
                      <p className="text-xs text-muted-foreground">{formatUpdatedAt(conversation.updatedAt)}</p>
                    </button>
                    <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-foreground focus-visible:ring-offset-1"
                        aria-label={`Rename ${conversation.title}`}
                        title="Rename"
                        onClick={(event) => {
                          event.stopPropagation();
                          openRename(conversation);
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-destructive focus-visible:ring-offset-1"
                        aria-label={`Delete ${conversation.title}`}
                        title="Delete"
                        onClick={(event) => {
                          event.stopPropagation();
                          setPendingDelete(conversation);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>

            {isFetchNextPageError ? (
              <div className="mt-2 flex flex-col items-start gap-1.5 px-1">
                <p role="alert" className="text-xs text-destructive">
                  Couldn&apos;t load older conversations.
                </p>
                <Button type="button" variant="outline" size="sm" onClick={() => void handleLoadMore()} disabled={isFetchingNextPage}>
                  {isFetchingNextPage ? "Loading…" : "Try again"}
                </Button>
              </div>
            ) : hasNextPage ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-2 w-full"
                onClick={() => void handleLoadMore()}
                disabled={isFetchingNextPage}
                aria-busy={isFetchingNextPage ? true : undefined}
              >
                {isFetchingNextPage ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    Loading older conversations…
                  </>
                ) : (
                  "Load older conversations"
                )}
              </Button>
            ) : null}

            <p className="sr-only" role="status" aria-live="polite">
              {`${conversations.length} conversation${conversations.length === 1 ? "" : "s"} shown${
                hasNextPage ? "; older conversations can be loaded" : ""
              }.`}
            </p>
          </>
        )}
      </div>

      <Dialog
        open={pendingRename !== null}
        onOpenChange={(open) => {
          if (!open) closeRename();
        }}
      >
        <DialogContent>
          <form onSubmit={handleRenameSubmit} noValidate>
            <DialogHeader>
              <DialogTitle>Rename conversation</DialogTitle>
              <DialogDescription>
                Only the title changes. Messages and citations stay as they are.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5 py-4">
              <Label htmlFor="conversation-title">Conversation title</Label>
              <Input
                id="conversation-title"
                value={renameValue}
                onChange={(event) => {
                  setRenameValue(event.target.value);
                  setRenameError(null);
                }}
                onFocus={(event) => event.currentTarget.select()}
                autoFocus
                autoComplete="off"
                disabled={isRenaming}
                aria-invalid={renameError ? true : undefined}
                aria-describedby={renameError ? "conversation-title-error" : undefined}
              />
              {renameError ? (
                <p id="conversation-title-error" role="alert" className="text-xs text-destructive">
                  {renameError}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeRename} disabled={isRenaming}>
                Cancel
              </Button>
              <Button type="submit" disabled={isRenaming}>
                {isRenaming ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this conversation?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `"${pendingDelete.title}" and all its messages will be permanently removed. This cannot be undone.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmDelete}
              disabled={isDeleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isDeleting ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
