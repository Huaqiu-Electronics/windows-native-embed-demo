// gerber-catalog.h -- what the host asked us to open, and what is actually there.
//
// HQDFM LITE receives a Gerber directory from DSH (docs/HQDFM-LITE.md §3.2) and may
// receive another one while it runs (§4.3). This demo does not render Gerber, but
// every way the hand-off can go wrong is the same as in the real product: the path
// arrives from another process, it may not exist, it may be a file instead of a
// directory, it may contain no Gerber at all, and the user has to be told which of
// those happened -- on screen, not only in a log.
//
// So the catalogue turns a path into data: the layers that would be loaded, their
// sizes, and an error *code* rather than a formatted message. Nothing here blocks,
// touches the network or allocates a surface.

#pragma once

#include <QString>
#include <QVector>

struct GerberLayer {
  QString fileName;  // "board-F_Cu.gtl", as it appears in the directory
  QString layer;     // "F_Cu" -- the layer this file is assumed to carry
  QString kind;      // "copper", "mask", "silk", "paste", "outline", "drill", "gerber"
  qint64 bytes = 0;
};

struct GerberCatalog {
  // The string the host handed over, kept verbatim: reporting the *received* path
  // is part of the contract, even when it turns out to be unusable.
  QString requestedPath;
  QString absolutePath;

  bool empty = true;       // no path was supplied at all
  bool exists = false;
  bool isFile = false;
  bool isDirectory = false;

  int fileCount = 0;        // files recognised as Gerber layers
  int otherFileCount = 0;   // regular files in the same directory that are not layers
  qint64 totalBytes = 0;

  QVector<GerberLayer> layers;

  QString errorCode;     // "", "missing", "not-a-file", "no-gerbers", "unsupported"
  QString errorMessage;  // human-readable detail for the error code

  bool ok() const { return errorCode.isEmpty(); }
  QString summary() const;   // "6 layers · 1.4 KB", or "error: missing"
  QString describe() const;  // one line for the diagnostic log
};

// Scans `path`. Never throws and never blocks; the result always names the path it
// was given, so a rejected request can still be echoed back to the host.
GerberCatalog catalogGerberPath(const QString& path);

// "512 B" / "1.4 KB" / "3.2 MB" -- short enough for a single status line.
QString formatByteCount(qint64 bytes);