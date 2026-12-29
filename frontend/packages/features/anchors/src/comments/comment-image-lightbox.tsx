"use client";

import { ProjectRecordingContext } from "@camera-path/ui-kit/project-recording-context";
import { X } from "lucide-react";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export function CommentImageLightbox({
  thumbnailSrc,
  originalSrc,
  alt,
  openLabel,
  thumbnailClassName,
  caption,
  onThumbnailError,
}: {
  thumbnailSrc: string;
  originalSrc: string;
  alt: string;
  openLabel: string;
  thumbnailClassName: string;
  caption?: string;
  onThumbnailError?: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const captionRegion = useRef<HTMLDivElement>(null);
  const backdropPress = useRef<{ pointerId: number; released: boolean } | null>(
    null,
  );
  const [viewing, setViewing] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const recording = useContext(ProjectRecordingContext);
  const open = viewing === originalSrc && !recording;
  const captionText = status === "loaded" && caption?.trim() ? caption : null;

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!open || !modal) return;
    const opener = trigger.current;
    const viewport = window.visualViewport;
    const fitViewport = () => {
      if (!viewport) return;
      modal.style.left = `${viewport.offsetLeft}px`;
      modal.style.top = `${viewport.offsetTop}px`;
      modal.style.width = `${viewport.width}px`;
      modal.style.height = `${viewport.height}px`;
    };

    // showModal focuses the close control before we can pass preventScroll.
    // Put it onscreen first, and make the trigger the native return target.
    fitViewport();
    viewport?.addEventListener("resize", fitViewport);
    viewport?.addEventListener("scroll", fitViewport);
    opener?.focus({ preventScroll: true });
    modal.showModal();
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      viewport?.removeEventListener("resize", fitViewport);
      viewport?.removeEventListener("scroll", fitViewport);
      modal.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label={openLabel}
        aria-haspopup="dialog"
        className="mt-2 block max-w-full cursor-zoom-in rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        onKeyDown={(event) => {
          // A held Escape can repeat here after focus returns from the lightbox.
          if (event.key === "Escape" && event.repeat) event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          backdropPress.current = null;
          setStatus("loading");
          setViewing(originalSrc);
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- same-origin cookie is required; don't proxy through the image optimizer. */}
        <img
          src={thumbnailSrc}
          alt={alt}
          onError={onThumbnailError}
          className={`max-w-full rounded object-contain ${thumbnailClassName}`}
        />
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            aria-label={alt}
            aria-modal="true"
            className="fixed top-0 left-0 m-0 h-dvh max-h-none w-full max-w-none touch-pinch-zoom overflow-hidden overscroll-none bg-transparent p-0 text-white backdrop:bg-black/75"
            onKeyDown={(event) => {
              // React portal events still bubble to the enclosing thread.
              event.stopPropagation();
              if (event.key === "Escape") {
                event.preventDefault();
                if (!event.repeat && !event.nativeEvent.isComposing)
                  setViewing(null);
              } else if (event.key === "Tab") {
                event.preventDefault();
                // Keep Tab within the close control and the caption's scroll region.
                const next =
                  event.target === closeButton.current && captionRegion.current
                    ? captionRegion.current
                    : closeButton.current;
                next?.focus({ preventScroll: true });
              }
            }}
            onCancel={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setViewing(null);
            }}
            onPointerDown={(event) => {
              backdropPress.current =
                event.isPrimary &&
                event.button === 0 &&
                event.target === event.currentTarget
                  ? { pointerId: event.pointerId, released: false }
                  : null;
            }}
            onPointerUp={(event) => {
              const press = backdropPress.current;
              const modal = event.currentTarget;
              // Implicit touch capture can retarget pointerup to the dialog.
              // Hit-test the release in client coordinates, even at page zoom.
              backdropPress.current =
                press?.pointerId === event.pointerId &&
                modal.ownerDocument.elementFromPoint(
                  event.clientX,
                  event.clientY,
                ) === modal
                  ? { pointerId: press.pointerId, released: true }
                  : null;
            }}
            onPointerCancel={() => {
              backdropPress.current = null;
            }}
            onClick={(event) => {
              event.stopPropagation();
              const press = backdropPress.current;
              backdropPress.current = null;
              // Let the browser decide whether the gesture was a click, and
              // keep the modal in place until it has received that click.
              if (
                press?.released &&
                event.target === event.currentTarget &&
                event.detail > 0 &&
                (!("pointerId" in event.nativeEvent) ||
                  event.nativeEvent.pointerId === press.pointerId)
              )
                setViewing(null);
            }}
          >
            <div className="pointer-events-none absolute inset-x-[min(1rem,10%)] inset-y-[min(3.5rem,40%)] grid grid-cols-1 grid-rows-1 place-items-center [container-type:size]">
              {status !== "error" && (
                <div className="relative" hidden={status !== "loaded"}>
                  {/* Fit to the available viewport area, not to the caption or image wrapper. */}
                  {/* eslint-disable-next-line @next/next/no-img-element -- the browser requests the authorized, uncropped original directly. */}
                  <img
                    src={originalSrc}
                    alt={alt}
                    draggable={false}
                    onLoad={() => setStatus("loaded")}
                    onError={() => setStatus("error")}
                    className="pointer-events-auto max-h-[100cqh] max-w-[100cqw] object-contain"
                  />
                  {captionText !== null && (
                    <div
                      ref={captionRegion}
                      role="region"
                      aria-label="Comment caption"
                      tabIndex={0}
                      className="pointer-events-auto absolute inset-x-0 bottom-0 mx-auto max-h-[min(75%,max(50%,3.5rem))] w-full max-w-xl touch-auto overflow-y-auto overscroll-contain bg-black/65 text-center text-sm text-white focus-visible:outline-2 -outline-offset-2 focus-visible:outline-white"
                    >
                      <p className="px-3 py-2 wrap-anywhere whitespace-pre-wrap sm:py-5">
                        {captionText}
                      </p>
                    </div>
                  )}
                </div>
              )}
              {status !== "loaded" && (
                <p
                  role={status === "error" ? "alert" : "status"}
                  className="pointer-events-auto mx-4 rounded-lg bg-neutral-900 px-4 py-3 text-center text-sm"
                >
                  {status === "error"
                    ? "Could not load the image."
                    : "Loading image…"}
                </p>
              )}
            </div>
            <button
              ref={closeButton}
              type="button"
              aria-label="Close image"
              className="absolute top-3 right-3 grid size-11 cursor-pointer place-items-center rounded-full bg-neutral-900 text-white hover:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              onClick={() => setViewing(null)}
            >
              <X aria-hidden="true" className="size-5" />
            </button>
          </dialog>,
          document.body,
        )}
    </>
  );
}
