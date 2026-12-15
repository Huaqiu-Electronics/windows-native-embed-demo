// gerber-catalog.cpp

#include "gerber-catalog.h"

#include <QDir>
#include <QFileInfo>
#include <QStringList>

#include <algorithm>

namespace {

struct ExtensionRule {
  const char* suffix;
  const char* layer;
  const char* kind;
};

// The usual aliases: KiCad, Altium/Protel and the various Gerber writers all name
// the same layer differently. A file that matches no rule still exists on disk, it
// just does not get a layer name -- see `otherFileCount`.
const ExtensionRule kRules[] = {
    {"gtl", "F_Cu", "copper"},        {"cmp", "F_Cu", "copper"},
    {"top", "F_Cu", "copper"},        {"gbl", "B_Cu", "copper"},
    {"sol", "B_Cu", "copper"},        {"bot", "B_Cu", "copper"},
    {"gts", "F_Mask", "mask"},        {"stc", "F_Mask", "mask"},
    {"smt", "F_Mask", "mask"},        {"gbs", "B_Mask", "mask"},
    {"sts", "B_Mask", "mask"},        {"smb", "B_Mask", "mask"},
    {"gto", "F_SilkS", "silk"},       {"gbo", "B_SilkS", "silk"},
    {"gtp", "F_Paste", "paste"},      {"gbp", "B_Paste", "paste"},
    {"gko", "Edge_Cuts", "outline"},  {"gm1", "Edge_Cuts", "outline"},
    {"gml", "Edge_Cuts", "outline"},  {"out", "Edge_Cuts", "outline"},
    {"drl", "Drill", "drill"},        {"xln", "Drill", "drill"},
    {"nc", "Drill", "drill"},         {"tap", "Drill", "drill"},
    {"gbr", "Gerber", "gerber"},      {"ger", "Gerber", "gerber"},
    {"art", "Gerber", "gerber"},      {"pho", "Gerber", "gerber"},
};

// Drawing order for the layer list: copper first, drill last, unclassified files
// never. The exact order is cosmetic; being stable is not -- a list that reshuffles
// between two scans of the same directory looks like a reload that did not happen.
int rankOf(const QString& kind) {
  if (kind == QLatin1String("copper")) return 0;
  if (kind == QLatin1String("mask")) return 1;
  if (kind == QLatin1String("silk")) return 2;
  if (kind == QLatin1String("paste")) return 3;
  if (kind == QLatin1String("outline")) return 4;
  if (kind == QLatin1String("drill")) return 5;
  if (kind == QLatin1String("gerber")) return 6;
  return 7;
}

// Returns false when the suffix is not a Gerber layer at all.
bool classify(const QString& suffix, QString* layer, QString* kind) {
  if (suffix.isEmpty()) {
    return false;
  }
  for (const ExtensionRule& rule : kRules) {
    if (suffix == QLatin1String(rule.suffix)) {
      *layer = QString::fromLatin1(rule.layer);
      *kind = QString::fromLatin1(rule.kind);
      return true;
    }
  }
  // Inner copper layers: g1..g9 (KiCad `*.g1`, `*.g2`, ... and Protel `*.g1`).
  if (suffix.size() == 2 && suffix.at(0) == QLatin1Char('g') &&
      suffix.at(1).isDigit()) {
    *layer = QStringLiteral("In%1_Cu").arg(suffix.at(1));
    *kind = QStringLiteral("copper");
    return true;
  }
  return false;
}

}  // namespace

QString formatByteCount(qint64 bytes) {
  if (bytes < 1024) {
    return QStringLiteral("%1 B").arg(bytes);
  }
  if (bytes < 1024 * 1024) {
    return QStringLiteral("%1 KB").arg(static_cast<double>(bytes) / 1024.0, 0, 'f', 1);
  }
  return QStringLiteral("%1 MB")
      .arg(static_cast<double>(bytes) / (1024.0 * 1024.0), 0, 'f', 1);
}

QString GerberCatalog::summary() const {
  if (!ok()) {
    return QStringLiteral("error: %1").arg(errorCode);
  }
  if (layers.isEmpty()) {
    return QStringLiteral("no layers");
  }
  return QStringLiteral("%1 layers · %2")
      .arg(layers.size())
      .arg(formatByteCount(totalBytes));
}

QString GerberCatalog::describe() const {
  return QStringLiteral(
             "path='%1' empty=%2 exists=%3 dir=%4 layers=%5 other=%6 bytes=%7 error=%8")
      .arg(requestedPath)
      .arg(empty ? 1 : 0)
      .arg(exists ? 1 : 0)
      .arg(isDirectory ? 1 : 0)
      .arg(layers.size())
      .arg(otherFileCount)
      .arg(totalBytes)
      .arg(errorCode.isEmpty() ? QStringLiteral("none") : errorCode);
}

GerberCatalog catalogGerberPath(const QString& path) {
  GerberCatalog catalog;
  catalog.requestedPath = path;
  catalog.empty = path.trimmed().isEmpty();
  if (catalog.empty) {
    catalog.errorCode = QStringLiteral("missing");
    catalog.errorMessage = QStringLiteral("no Gerber path was supplied");
    return catalog;
  }

  const QFileInfo info(path);
  catalog.exists = info.exists();
  if (!catalog.exists) {
    catalog.errorCode = QStringLiteral("missing");
    catalog.errorMessage = QStringLiteral("%1 does not exist").arg(QDir::toNativeSeparators(path));
    return catalog;
  }

  catalog.absolutePath = QDir::toNativeSeparators(info.absoluteFilePath());
  catalog.isFile = info.isFile();
  catalog.isDirectory = info.isDir();

  const auto appendLayer = [&catalog](const QFileInfo& file) {
    QString layer;
    QString kind;
    const QString suffix = file.suffix().toLower();
    if (!classify(suffix, &layer, &kind)) {
      ++catalog.otherFileCount;
      return;
    }
    GerberLayer entry;
    entry.fileName = file.fileName();
    entry.layer = layer;
    entry.kind = kind;
    entry.bytes = file.size();
    catalog.totalBytes += entry.bytes;
    catalog.layers.append(entry);
  };

  if (catalog.isFile) {
    appendLayer(info);
    if (catalog.layers.isEmpty()) {
      catalog.errorCode = QStringLiteral("unsupported");
      catalog.errorMessage = QStringLiteral("%1 is not a recognised Gerber file")
                                 .arg(info.fileName());
      return catalog;
    }
  } else if (catalog.isDirectory) {
    const QFileInfoList entries =
        QDir(info.absoluteFilePath())
            .entryInfoList(QDir::Files | QDir::NoDotAndDotDot, QDir::NoSort);
    for (const QFileInfo& entry : entries) {
      appendLayer(entry);
    }
    if (catalog.layers.isEmpty()) {
      catalog.errorCode = QStringLiteral("no-gerbers");
      catalog.errorMessage = QStringLiteral("no Gerber layers under %1 (%2 other file(s))")
                                 .arg(QDir::toNativeSeparators(info.absoluteFilePath()))
                                 .arg(catalog.otherFileCount);
      return catalog;
    }
  } else {
    catalog.errorCode = QStringLiteral("not-a-file");
    catalog.errorMessage = QStringLiteral("%1 is neither a file nor a directory").arg(path);
    return catalog;
  }

  std::sort(catalog.layers.begin(), catalog.layers.end(),
            [](const GerberLayer& left, const GerberLayer& right) {
              const int leftRank = rankOf(left.kind);
              const int rightRank = rankOf(right.kind);
              if (leftRank != rightRank) {
                return leftRank < rightRank;
              }
              const int byLayer = QString::localeAwareCompare(left.layer, right.layer);
              if (byLayer != 0) {
                return byLayer < 0;
              }
              return QString::localeAwareCompare(left.fileName, right.fileName) < 0;
            });

  catalog.fileCount = catalog.layers.size();
  return catalog;
}