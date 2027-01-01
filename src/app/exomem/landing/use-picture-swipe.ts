"use client";

import { useRef, type PointerEvent, type RefObject } from "react";
import type { ShapeDrawing } from "@/components/exomem/point-field/drawings/shape";
import { swipeEnds } from "./swipe";

/**
 * On a phone the picture goes with the finger, and the next one comes in from the other side.
 * Returns the handlers of the picture's own element.
 */
export function usePictureSwipe(
  drawing: RefObject<ShapeDrawing | null>,
  { started, turn }: { started: () => void; turn: (direction: 1 | -1) => void }
) {
  const finger = useRef<{ x: number; y: number; at: number; on: boolean } | null>(null);

  function end(event: PointerEvent, cancelled = false) {
    const touch = finger.current;
    finger.current = null;
    if (!touch?.on || !drawing.current) return;
    const dx = event.clientX - touch.x;
    drawing.current.drag(0);
    const direction = cancelled ? 0 : swipeEnds(dx, event.timeStamp - touch.at);
    if (!direction) return;
    turn(direction);
    drawing.current.arrive(direction, dx);
  }

  return {
    onPointerDown(event: PointerEvent) {
      if (event.pointerType !== "mouse")
        finger.current = { x: event.clientX, y: event.clientY, at: event.timeStamp, on: false };
    },
    onPointerMove(event: PointerEvent) {
      const touch = finger.current;
      if (!touch || !drawing.current) return;
      const dx = event.clientX - touch.x;
      if (!touch.on) {
        if (Math.abs(dx) <= 8 || Math.abs(dx) <= Math.abs(event.clientY - touch.y)) return;
        touch.on = true;
        started();
      }
      drawing.current.drag(dx);
    },
    onPointerUp: end,
    onPointerCancel: (event: PointerEvent) => end(event, true),
  };
}
