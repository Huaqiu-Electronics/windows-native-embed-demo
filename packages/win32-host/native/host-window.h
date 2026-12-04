// host-window.h -- owns the Win32 child window that acts as the on-screen
// "workspace" for the embedded native application.
//
// The host window is intentionally dumb: it is a plain WS_CHILD window that
// keeps track of one embedded child HWND, mirrors its own client size onto that
// child, and paints a neutral background when no child is registered.

#pragma once

#include "win32-utils.h"

#include <cstddef>
#include <string>

namespace host {

struct RectPx {
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
};

struct HostWindow {
  HWND hwnd = nullptr;
  HWND child = nullptr;
  UINT dpi = 96;
  RectPx bounds{};
  bool hasBounds = false;
  // Last size we pushed into the child, used to avoid redundant SetWindowPos
  // calls (WM_SIZE fires a lot while dragging a window edge).
  int childWidth = 0;
  int childHeight = 0;
};

// Registers the dedicated window class exactly once. Returns false and fills
// `error` when Win32 refuses the registration.
bool EnsureWindowClassRegistered(std::string* error);

// Creates the host window as a WS_CHILD of `parent`.
HostWindow* CreateHost(HWND parent, const RectPx& bounds, std::string* error);

// Looks up a live host. Returns nullptr for unknown or destroyed handles.
HostWindow* Find(HWND hostHwnd);

// Moves/resizes the host (physical pixels, relative to `parent`'s client area)
// and mirrors the new client size onto the registered child.
void ResizeHost(HostWindow* host, const RectPx& bounds);

// Registers the embedded child and immediately fits it to the host client area.
bool RegisterChild(HostWindow* host, HWND child, std::string* error);

// Forgets the child. The child window itself is *not* touched: reparenting it
// back to the desktop is the Qt process' responsibility.
void UnregisterChild(HostWindow* host);

void SetVisible(HostWindow* host, bool visible);

// Moves keyboard focus into the embedded application when possible.
bool FocusHost(HostWindow* host, std::string* error);

// Destroys the host window (and with it any registered child parenting).
void DestroyHost(HostWindow* host);

// Destroys every host window still alive. Used on addon teardown / app quit.
void DestroyAllHosts();

std::size_t HostCount();

// Drops registry entries whose HWND was destroyed behind our back (for example
// when the Electron window was closed without calling destroy()).
void PruneDeadHosts();

// Resizes the child to the host client rect when it is still our child.
bool SyncChild(HostWindow* host);

}  // namespace host
