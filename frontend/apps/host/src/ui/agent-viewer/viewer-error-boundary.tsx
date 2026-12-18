"use client";
import { Component, type ReactNode } from "react";
import type { ViewerSession } from "./viewer-session";

export class ViewerErrorBoundary extends Component<
  { session: ViewerSession; children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    this.props.session.fail(error);
  }
  render() {
    return this.state.error ? (
      <p role="alert">{this.state.error.message}</p>
    ) : (
      this.props.children
    );
  }
}
