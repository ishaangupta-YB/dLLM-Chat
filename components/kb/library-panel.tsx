"use client";
// Knowledge-base library: collections (create, rename, delete, what may leave
// the device), their documents (status, size, pages, OCR, delete) and file
// upload by picker or drag and drop. Storage usage and a "Keep data on this
// device" button (navigator.storage.persist) sit at the top. Documents are
// parsed and indexed in a worker and never leave the browser here.
import { useCallback, useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from "react";
import {
  CheckIcon,
  ChevronRightIcon,
  DatabaseIcon,
  FileIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderPlusIcon,
  HardDriveIcon,
  ImageIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PresentationIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { EgressMode, KbCollection, KbDocRecord } from "@/lib/kb/contracts";
import { useKbUiStore } from "@/lib/kb/ui-store";
import { useChatStore } from "@/lib/store/chat-store";
import { cn } from "@/lib/utils";
import { EGRESS_MODES, formatBytes, formatCount } from "./format";
import { IngestStatus } from "./ingest-progress";
import { toggleChatCollection, useActiveKbScope } from "./scope";

/** File picker filter: formats the ingest worker parses. */
export const KB_ACCEPT = ".pdf,.docx,.pptx,.xlsx,.csv,.tsv,.md,.markdown,.txt,.html,.htm,.png,.jpg,.jpeg,.webp";

export function LibraryPanel() {
  const open = useKbUiStore((s) => s.libraryOpen);
  const setOpen = useKbUiStore((s) => s.setLibraryOpen);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-md" data-testid="kb-library">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="flex items-center gap-2">
            <DatabaseIcon className="size-4 text-primary" /> Knowledge base
          </SheetTitle>
          <SheetDescription>Documents are read and indexed in this browser. Choose per collection what may be sent to the model.</SheetDescription>
        </SheetHeader>
        {open && <LibraryBody />}
      </SheetContent>
    </Sheet>
  );
}

function LibraryBody() {
  const collections = useKbUiStore((s) => s.collections);
  const loaded = useKbUiStore((s) => s.loaded);
  const loadError = useKbUiStore((s) => s.loadError);
  const focusId = useKbUiStore((s) => s.libraryCollectionId);
  const create = useKbUiStore((s) => s.createCollection);
  const [name, setName] = useState("");
  const [justCreated, setJustCreated] = useState<string | null>(null);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    const c = await create(name || `Collection ${collections.length + 1}`);
    if (c) {
      setName("");
      setJustCreated(c.id);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <StorageBar />
      <form onSubmit={onCreate} className="flex gap-2 border-b px-4 py-3">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="New collection name"
          aria-label="New collection name"
          maxLength={80}
          className="h-8 text-sm"
        />
        <Button type="submit" size="sm" data-testid="kb-create-collection">
          <FolderPlusIcon /> Create
        </Button>
      </form>
      <div className="flex flex-col gap-2 p-3">
        {!loaded && <p className="px-1 text-muted-foreground text-sm">Opening your library…</p>}
        {loadError && (
          <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-destructive text-sm">
            {loadError}
          </p>
        )}
        {loaded && !collections.length && !loadError && (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-4 py-8 text-center">
            <DatabaseIcon className="size-6 text-muted-foreground" />
            <p className="font-medium text-sm">No collections yet</p>
            <p className="max-w-64 text-muted-foreground text-xs">Create a collection, add PDFs, Word, PowerPoint, spreadsheets or text, then ask questions about them in any chat.</p>
          </div>
        )}
        {collections.map((c) => (
          <CollectionCard key={c.id} collection={c} defaultOpen={c.id === focusId || c.id === justCreated || collections.length === 1} />
        ))}
      </div>
    </div>
  );
}

function StorageBar() {
  const storage = useKbUiStore((s) => s.storage);
  const persisted = useKbUiStore((s) => s.persisted);
  const requestPersist = useKbUiStore((s) => s.requestPersist);
  const refreshStorage = useKbUiStore((s) => s.refreshStorage);
  useEffect(() => {
    void refreshStorage();
  }, [refreshStorage]);
  const pct = storage?.quota ? Math.min(100, (storage.usage / storage.quota) * 100) : 0;
  return (
    <div className="flex flex-col gap-2 border-b px-4 py-3" data-testid="kb-storage">
      <div className="flex items-center gap-2 text-xs">
        <HardDriveIcon className="size-3.5 text-muted-foreground" />
        <span className="text-muted-foreground">
          {storage ? `Using ${formatBytes(storage.usage)} of ${formatBytes(storage.quota)} in this browser` : "Storage usage unavailable"}
        </span>
        {persisted ? (
          <Badge variant="outline" className="ml-auto h-5 gap-1 rounded-full px-1.5 font-normal text-[11px] text-emerald-700 dark:text-emerald-400">
            <ShieldCheckIcon /> Kept on this device
          </Badge>
        ) : (
          <Button type="button" size="xs" variant="outline" className="ml-auto" onClick={() => void requestPersist()} data-testid="kb-persist">
            Keep data on this device
          </Button>
        )}
      </div>
      {storage && <Progress value={pct} className="h-1" aria-label={`Storage used: ${Math.round(pct)}%`} />}
      <EmbedStatus />
    </div>
  );
}

/** Semantic search readiness: embeddings are built in the KB worker after ingestion. */
function EmbedStatus() {
  const embed = useKbUiStore((s) => s.embed);
  if (!embed) return null;
  const model = embed.modelId ? embed.modelId.split("/").pop() : undefined;
  let text: string;
  if (embed.state === "off") text = "Keyword search only (semantic search is off on this device)";
  else if (embed.state === "error") text = `Semantic search unavailable${embed.error ? `: ${embed.error}` : ""}. Keyword search still works.`;
  else if (embed.state === "loading") text = "Loading the semantic search model…";
  else if (embed.state === "embedding") text = `Building semantic index: ${formatCount(embed.doneChunks)} of ${formatCount(embed.totalChunks)} passages`;
  else text = `Semantic search ready${model ? ` (${model})` : ""}`;
  const pct = embed.totalChunks ? Math.round((embed.doneChunks / embed.totalChunks) * 100) : 0;
  return (
    <div className="flex flex-col gap-1" data-testid="kb-embed-status" data-state={embed.state}>
      <p className="flex items-center gap-2 text-muted-foreground text-xs">
        <SparklesIcon className="size-3.5 shrink-0" aria-hidden /> {text}
      </p>
      {embed.state === "embedding" && <Progress value={pct} className="h-1" aria-label={`Semantic index ${pct}% built`} />}
    </div>
  );
}

function CollectionCard({ collection, defaultOpen }: { collection: KbCollection; defaultOpen: boolean }) {
  const docs = useKbUiStore((s) => s.docs);
  const mine = docs.filter((d) => d.collectionId === collection.id);
  const [open, setOpen] = useState(defaultOpen);
  const [renaming, setRenaming] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const rename = useKbUiStore((s) => s.renameCollection);
  const remove = useKbUiStore((s) => s.deleteCollection);
  const scope = useActiveKbScope();
  const inChat = scope.collectionIds.includes(collection.id);
  const hasChat = useChatStore((s) => s.settings.appMode === "chat");
  const bytes = mine.reduce((a, d) => a + d.bytes, 0);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-xl border bg-card/50" data-testid="kb-collection" data-collection-id={collection.id}>
      <div className="flex items-center gap-1 px-2 py-1.5">
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
          {renaming ? null : (
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-sm" data-testid="kb-collection-name">
                {collection.name}
              </span>
              <span className="block text-muted-foreground text-xs">
                {formatCount(mine.length)} document{mine.length === 1 ? "" : "s"}
                {bytes ? ` · ${formatBytes(bytes)}` : ""} · {EGRESS_MODES.find((m) => m.id === collection.egressMode)?.label}
              </span>
            </span>
          )}
        </CollapsibleTrigger>
        {renaming && (
          <RenameForm
            initial={collection.name}
            onDone={(v) => {
              setRenaming(false);
              if (v) void rename(collection.id, v);
            }}
          />
        )}
        {hasChat && !renaming && (
          <Button
            type="button"
            size="xs"
            variant={inChat ? "secondary" : "outline"}
            aria-pressed={inChat}
            data-testid="kb-use-in-chat"
            onClick={() => toggleChatCollection(collection.id)}
            className="shrink-0"
          >
            {inChat ? <CheckIcon /> : null}
            {inChat ? "In this chat" : "Use in chat"}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" variant="ghost" className="size-7 shrink-0" aria-label={`More actions for ${collection.name}`}>
              <MoreHorizontalIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setRenaming(true)}>
              <PencilIcon /> Rename
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setConfirmDelete(true)}>
              <Trash2Icon /> Delete collection
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <CollapsibleContent className="flex flex-col gap-3 border-t px-3 py-3">
        <EgressPicker collection={collection} />
        <DropZone collectionId={collection.id} />
        {mine.length > 0 && (
          <ul className="flex flex-col gap-1" aria-label={`Documents in ${collection.name}`}>
            {mine
              .slice()
              .sort((a, b) => b.createdAt - a.createdAt)
              .map((d) => (
                <DocRow key={d.id} doc={d} />
              ))}
          </ul>
        )}
      </CollapsibleContent>
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{collection.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Its {mine.length} document{mine.length === 1 ? "" : "s"}, their text and indexes are removed from this browser. Chats keep their answers, but citations can no longer open.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void remove(collection.id)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Collapsible>
  );
}

function RenameForm({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.select();
  }, []);
  return (
    <form
      className="flex min-w-0 flex-1 gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        onDone(v);
      }}
    >
      <Input
        ref={ref}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), onDone(null))}
        onBlur={() => onDone(v)}
        aria-label="Collection name"
        maxLength={80}
        className="h-7 text-sm"
      />
    </form>
  );
}

function EgressPicker({ collection }: { collection: KbCollection }) {
  const setMode = useKbUiStore((s) => s.setEgressMode);
  const id = useId();
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1 font-medium text-muted-foreground text-xs">What may leave this device</legend>
      <div role="radiogroup" aria-labelledby={`${id}-l`} className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-0.5">
        <span id={`${id}-l`} className="sr-only">
          What may leave this device for {collection.name}
        </span>
        {EGRESS_MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={collection.egressMode === m.id}
            aria-describedby={`${id}-${m.id}`}
            onClick={() => void setMode(collection.id, m.id as EgressMode)}
            className={cn(
              "h-7 rounded-md px-1.5 font-medium text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
              collection.egressMode === m.id ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {m.label}
          </button>
        ))}
      </div>
      {EGRESS_MODES.map((m) => (
        <p key={m.id} id={`${id}-${m.id}`} className={cn("text-muted-foreground text-xs", collection.egressMode !== m.id && "sr-only")}>
          {m.hint}
        </p>
      ))}
    </fieldset>
  );
}

function DropZone({ collectionId }: { collectionId: string }) {
  const upload = useKbUiStore((s) => s.upload);
  const uploading = useKbUiStore((s) => s.uploading);
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const onFiles = useCallback((files: File[]) => void upload(collectionId, files), [upload, collectionId]);
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes("Files");
  return (
    <div
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setOver(false);
        onFiles(Array.from(e.dataTransfer.files));
      }}
      data-testid="kb-dropzone"
      className={cn(
        "flex flex-col items-center gap-1.5 rounded-lg border border-dashed px-3 py-4 text-center transition-colors",
        over ? "border-primary bg-primary/5" : "bg-background/40",
      )}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={KB_ACCEPT}
        className="hidden"
        aria-label="Add documents"
        data-testid="kb-file-input"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (files.length) onFiles(files);
        }}
      />
      <UploadIcon className="size-4 text-muted-foreground" />
      <p className="text-muted-foreground text-xs">
        Drop files here or{" "}
        <button type="button" onClick={() => inputRef.current?.click()} className="font-medium text-primary underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none">
          choose files
        </button>
      </p>
      <p className="text-[11px] text-muted-foreground/80">PDF, DOCX, PPTX, XLSX, CSV, HTML, Markdown, text, images</p>
      {uploading > 0 && <p className="text-primary text-xs">Reading {uploading} file{uploading === 1 ? "" : "s"}…</p>}
    </div>
  );
}

function DocIcon({ format }: { format: KbDocRecord["format"] }) {
  const cls = "size-4 shrink-0 text-muted-foreground";
  if (format === "pdf" || format === "docx" || format === "markdown" || format === "text" || format === "html") return <FileTextIcon className={cls} aria-hidden />;
  if (format === "xlsx" || format === "csv") return <FileSpreadsheetIcon className={cls} aria-hidden />;
  if (format === "pptx") return <PresentationIcon className={cls} aria-hidden />;
  if (format === "image") return <ImageIcon className={cls} aria-hidden />;
  return <FileIcon className={cls} aria-hidden />;
}

function DocRow({ doc }: { doc: KbDocRecord }) {
  const progress = useKbUiStore((s) => s.progress[doc.id]);
  const remove = useKbUiStore((s) => s.deleteDoc);
  const openViewer = useKbUiStore((s) => s.openViewer);
  const status = progress?.status ?? doc.status;
  return (
    <li className="group flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1.5 hover:bg-accent/40" data-testid="kb-doc" data-doc-id={doc.id}>
      <DocIcon format={doc.format} />
      <div className="min-w-0 flex-1">
        {status === "ready" ? (
          <button
            type="button"
            onClick={() => {
              // The library is a modal sheet: close it so the viewer is usable.
              useKbUiStore.getState().setLibraryOpen(false);
              openViewer({ docId: doc.id, docName: doc.name, citations: [], index: -1 });
            }}
            className="block max-w-full truncate rounded text-left font-medium text-[13px] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
            title={doc.title ?? doc.name}
          >
            {doc.name}
          </button>
        ) : (
          <span className="block truncate font-medium text-[13px]" title={doc.name}>
            {doc.name}
          </span>
        )}
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs">
          <span>{formatBytes(doc.bytes)}</span>
          {doc.pages ? <span>· {doc.pages} page{doc.pages === 1 ? "" : "s"}</span> : null}
          {doc.ocr ? (
            <Badge variant="outline" className="h-4 rounded px-1 font-normal text-[10px]" title={`${doc.ocr.engine}, mean confidence ${Math.round(doc.ocr.confidenceMean * 100)}%`}>
              OCR {doc.ocr.pages}p
            </Badge>
          ) : null}
        </span>
      </div>
      <IngestStatus status={status} progress={progress} error={doc.error} />
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="size-7 shrink-0 text-muted-foreground opacity-100 hover:text-destructive md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
        aria-label={`Delete ${doc.name}`}
        onClick={() => void remove(doc.id)}
      >
        <Trash2Icon />
      </Button>
    </li>
  );
}
