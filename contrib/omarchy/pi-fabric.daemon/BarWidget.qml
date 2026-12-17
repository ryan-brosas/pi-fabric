import QtQuick
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

BarWidget {
  id: root
  moduleName: "pi-fabric.daemon"
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  property bool popupOpen: false
  property bool daemonRunning: false
  property bool cliAvailable: true
  property bool autoRefresh: false
  property bool refreshPending: false
  property int daemonPid: 0
  property int activeJobs: 0
  property int queuedJobs: 0
  property int deadLetterJobs: 0
  property int enabledActors: 0
  property int enabledSchedules: 0
  property int openDecisions: 0
  property int activeConversations: 0
  property int totalConversations: 0
  property int openBreakers: 0
  property real rollingSpendUsd: 0
  property int parkedWorktrees: 0
  property int waitingDepsJobs: 0

  function close() {
    popupOpen = false
  }

  function sanitizePlain(raw) {
    var s = String(raw || "")
    s = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    s = s.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ").trim()
    if (s.length > 160) return s.slice(0, 159) + "…"
    return s
  }

  function clampInt(value, minVal, maxVal) {
    var n = Number(value)
    if (!Number.isFinite(n)) return minVal
    var t = Math.trunc(n)
    if (t < minVal) return minVal
    if (t > maxVal) return maxVal
    return t
  }

  function clampFloat(value, minVal, maxVal) {
    var n = Number(value)
    if (!Number.isFinite(n)) return minVal
    if (n < minVal) return minVal
    if (n > maxVal) return maxVal
    return n
  }

  function formatUsd(amount) {
    return "$" + clampFloat(amount, 0, 1000000).toFixed(2)
  }

  function buildBarText() {
    var glyph = root.daemonRunning ? "\u{F048B}" : "\u{F048C}"
    var factoryAlerts = root.openBreakers + root.parkedWorktrees
    var attention = root.openDecisions + root.deadLetterJobs + factoryAlerts
    if (factoryAlerts > 0) return sanitizePlain(glyph + " !" + Commons.I18n.formatNumber(attention))
    if (attention > 0) return sanitizePlain(glyph + " " + Commons.I18n.formatNumber(attention))
    if (root.daemonRunning && root.activeJobs > 0) return sanitizePlain(glyph + " " + Commons.I18n.formatNumber(root.activeJobs))
    return glyph
  }

  function buildTooltip() {
    if (!root.cliAvailable) return sanitizePlain(strings.t("tooltip.unavailable"))
    if (!root.daemonRunning) return sanitizePlain(strings.t("tooltip.stopped"))
    var base = strings.t("tooltip.running")
      .arg(String(root.daemonPid))
      .arg(Commons.I18n.formatNumber(root.activeJobs))
      .arg(Commons.I18n.formatNumber(root.queuedJobs))
      .arg(Commons.I18n.formatNumber(root.deadLetterJobs))
      .arg(Commons.I18n.formatNumber(root.openDecisions))
    if (root.openBreakers > 0 || root.parkedWorktrees > 0 || root.waitingDepsJobs > 0 || root.rollingSpendUsd > 0) {
      base += " - " + strings.t("tooltip.factory")
        .arg(Commons.I18n.formatNumber(root.openBreakers))
        .arg(Commons.I18n.formatNumber(root.parkedWorktrees))
        .arg(Commons.I18n.formatNumber(root.waitingDepsJobs))
        .arg(root.formatUsd(root.rollingSpendUsd))
    }
    return sanitizePlain(base)
  }

  function applyWidgetOutput(rawText) {
    var text = String(rawText || "").trim()
    if (!text || text.length > 65536) return
    var data = null
    try {
      data = JSON.parse(text)
    } catch (e) {
      return
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return
    root.cliAvailable = true
    root.daemonRunning = data.running === true
    root.daemonPid = root.daemonRunning ? root.clampInt(data.pid, 0, 4194304) : 0
    root.activeJobs = root.clampInt(data.activeJobs, 0, 100000)
    root.queuedJobs = root.clampInt(data.queuedJobs, 0, 1000000)
    root.deadLetterJobs = root.clampInt(data.deadLetterJobs, 0, 1000000)
    root.enabledActors = root.clampInt(data.enabledActors, 0, 100000)
    root.enabledSchedules = root.clampInt(data.enabledSchedules, 0, 100000)
    root.openDecisions = root.clampInt(data.openDecisions, 0, 100000)
    root.activeConversations = root.clampInt(data.activeConversations, 0, 100000)
    root.totalConversations = root.clampInt(data.totalConversations, 0, 1000000)
    root.openBreakers = root.clampInt(data.openBreakers, 0, 100000)
    root.rollingSpendUsd = root.clampFloat(data.rollingSpendUsd, 0, 1000000)
    root.parkedWorktrees = root.clampInt(data.parkedWorktrees, 0, 1000000)
    root.waitingDepsJobs = root.clampInt(data.waitingDepsJobs, 0, 1000000)
  }

  function refresh() {
    if (statusProc.running) {
      root.refreshPending = true
      return
    }
    statusProc.command = ["pi-fabric", "daemon", "widget", "--json"]
    statusProc.running = true
  }

  function toggleDaemon() {
    if (controlProc.running) return
    controlProc.command = root.daemonRunning
      ? ["pi-fabric", "daemon", "stop"]
      : ["pi-fabric", "daemon", "start", "--idle-exit-ms", "0", "--desktop-notifications"]
    controlProc.running = true
  }

  function openStatusTerminal() {
    if (terminalProc.running) return
    terminalProc.command = ["omarchy-launch-tui", "pi-fabric", "daemon", "status"]
    terminalProc.running = true
    root.popupOpen = false
  }

  Commons.Translations {
    id: strings
    directory: Qt.resolvedUrl("i18n")
  }

  ShellIpc {
    target: "pi-fabric.daemon"

    function refresh(): void {
      root.broadcast("refresh")
    }
  }

  Process {
    id: statusProc
    stdout: StdioCollector {
      id: statusStdout
      waitForEnd: true
    }
    onExited: function(exitCode) {
      if (exitCode === 0) {
        root.applyWidgetOutput(statusStdout.text)
      } else {
        root.cliAvailable = false
        root.daemonRunning = false
        root.daemonPid = 0
        root.openBreakers = 0
        root.rollingSpendUsd = 0
        root.parkedWorktrees = 0
        root.waitingDepsJobs = 0
      }
      if (root.refreshPending) {
        root.refreshPending = false
        Qt.callLater(root.refresh)
      }
    }
  }

  Process {
    id: controlProc
    onExited: function() {
      Qt.callLater(root.refresh)
    }
  }

  Process {
    id: terminalProc
  }

  Timer {
    id: pollTimer
    interval: 10000
    running: root.autoRefresh
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }

  Component.onCompleted: root.refresh()

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    centerFigures: false
    active: root.openDecisions > 0 || root.deadLetterJobs > 0 || root.openBreakers > 0 || root.parkedWorktrees > 0
    dimmed: !root.daemonRunning && root.openDecisions === 0 && root.openBreakers === 0 && root.parkedWorktrees === 0
    text: root.buildBarText()
    tooltipText: root.buildTooltip()
    onPressed: function(mouseButton) {
      if (mouseButton === Qt.RightButton) {
        root.refresh()
      } else {
        if (!root.popupOpen) root.refresh()
        root.popupOpen = !root.popupOpen
      }
    }
  }

  PopupCard {
    id: popup
    anchorItem: root
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: popup.fittedContentWidth(Style.space(300))
    contentHeight: popup.fittedContentHeight(column.implicitHeight)

    Column {
      id: column
      width: parent ? parent.width : Style.space(300)
      spacing: Style.space(8)

      Text {
        textFormat: Text.PlainText
        text: strings.t("title")
        color: Commons.Color.popups.text
        font.family: Style.font.family
        font.pixelSize: Style.font.subtitle
        font.bold: true
      }

      Text {
        textFormat: Text.PlainText
        text: !root.cliAvailable
          ? strings.t("status.unavailable")
          : (root.daemonRunning
            ? strings.t("status.running").arg(String(root.daemonPid))
            : strings.t("status.stopped"))
        color: root.daemonRunning ? Commons.Color.popups.text : Commons.Color.urgent
        font.family: Style.font.family
        font.pixelSize: Style.font.body
        font.bold: true
      }

      Text {
        textFormat: Text.PlainText
        text: strings.t("metric.conversations")
          .arg(Commons.I18n.formatNumber(root.activeConversations))
          .arg(Commons.I18n.formatNumber(root.totalConversations))
        color: Commons.Color.popups.text
        font.family: Style.font.family
        font.pixelSize: Style.font.body
      }

      Text {
        textFormat: Text.PlainText
        text: strings.tn("metric.jobs", root.activeJobs)
          .arg(Commons.I18n.formatNumber(root.activeJobs))
          .arg(Commons.I18n.formatNumber(root.queuedJobs))
          .arg(Commons.I18n.formatNumber(root.deadLetterJobs))
        color: root.deadLetterJobs > 0 ? Commons.Color.urgent : Commons.Color.popups.text
        font.family: Style.font.family
        font.pixelSize: Style.font.body
      }

      Text {
        textFormat: Text.PlainText
        text: strings.tn("metric.actors", root.enabledActors)
          .arg(Commons.I18n.formatNumber(root.enabledActors))
          .arg(Commons.I18n.formatNumber(root.enabledSchedules))
        color: Commons.Color.popups.text
        font.family: Style.font.family
        font.pixelSize: Style.font.body
      }

      Text {
        textFormat: Text.PlainText
        text: root.sanitizePlain(
          strings.tn("metric.decisions", root.openDecisions)
            .arg(Commons.I18n.formatNumber(root.openDecisions))
        )
        color: root.openDecisions > 0 ? Commons.Color.urgent : Commons.Color.popups.text
        font.family: Style.font.family
        font.pixelSize: Style.font.body
      }

      Text {
        textFormat: Text.PlainText
        text: root.sanitizePlain(
          strings.t("metric.factory.alerts")
            .arg(Commons.I18n.formatNumber(root.openBreakers))
            .arg(Commons.I18n.formatNumber(root.parkedWorktrees))
        )
        color: (root.openBreakers > 0 || root.parkedWorktrees > 0) ? Commons.Color.urgent : Commons.Color.popups.text
        font.family: Style.font.family
        font.pixelSize: Style.font.body
      }

      Text {
        textFormat: Text.PlainText
        text: root.sanitizePlain(
          strings.t("metric.factory.ops")
            .arg(Commons.I18n.formatNumber(root.waitingDepsJobs))
            .arg(root.formatUsd(root.rollingSpendUsd))
        )
        color: Commons.Color.popups.text
        font.family: Style.font.family
        font.pixelSize: Style.font.body
      }

      Row {
        spacing: Style.space(6)

        Button {
          bordered: true
          text: root.daemonRunning ? strings.t("action.stop") : strings.t("action.start")
          onClicked: root.toggleDaemon()
        }

        Button {
          bordered: true
          text: strings.t("action.refresh")
          onClicked: root.refresh()
        }
      }

      Row {
        spacing: Style.space(6)

        Button {
          bordered: true
          selected: root.autoRefresh
          text: root.autoRefresh ? strings.t("action.autoRefreshOn") : strings.t("action.autoRefreshOff")
          onClicked: root.autoRefresh = !root.autoRefresh
        }

        Button {
          bordered: true
          text: strings.t("action.status")
          onClicked: root.openStatusTerminal()
        }
      }
    }
  }
}
