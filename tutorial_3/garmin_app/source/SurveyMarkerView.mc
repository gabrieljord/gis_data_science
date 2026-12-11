import Toybox.Graphics;
import Toybox.Lang;
import Toybox.Position;
import Toybox.Time;
import Toybox.Timer;
import Toybox.WatchUi;

class SurveyMarkerView extends WatchUi.View {
    private var _lastPosInfo as Position.Info? = null;
    private var _lastMarkedId as Number? = null;
    private var _lastMarkedLat as Double? = null;
    private var _lastMarkedLon as Double? = null;
    private var _bannerUntilSec as Number = 0;
    private var _bannerTimer as Timer.Timer? = null;
    private var _syncStatus as String = "Ready";

    function initialize() {
        View.initialize();
    }

    function onLayout(dc as Graphics.Dc) as Void {
    }

    function onShow() as Void {
        WatchUi.requestUpdate();
    }

    function onHide() as Void {
    }

    function onPosition(info as Position.Info) as Void {
        _lastPosInfo = info;
        WatchUi.requestUpdate();
    }

    function getLatestPosition() as Position.Info? {
        if (_lastPosInfo != null) {
            return _lastPosInfo;
        }
        return Position.getInfo();
    }

    function setSyncStatus(status as String) as Void {
        _syncStatus = status;
        WatchUi.requestUpdate();
    }

    function getSyncStatus() as String {
        return _syncStatus;
    }

    function recordMarkedFeedback(id as Number, lat as Double, lon as Double) as Void {
        _lastMarkedId = id;
        _lastMarkedLat = lat;
        _lastMarkedLon = lon;
        _bannerUntilSec = Time.now().value() + 2;

        if (_bannerTimer != null) {
            (_bannerTimer as Timer.Timer).stop();
        } else {
            _bannerTimer = new Timer.Timer();
        }
        (_bannerTimer as Timer.Timer).start(method(:onBannerTimeout), 2100, false);
        WatchUi.requestUpdate();
    }

    function onBannerTimeout() as Void {
        WatchUi.requestUpdate();
    }

    private function formatGpsLabel(info as Position.Info?) as String {
        if (info == null || info.position == null || info.accuracy == null) {
            return "NO FIX";
        }
        var q = info.accuracy as Position.Quality;
        if (q >= Position.QUALITY_GOOD) {
            return "GPS: GOOD";
        } else if (q == Position.QUALITY_USABLE) {
            return "GPS: USABLE";
        } else if (q == Position.QUALITY_POOR) {
            return "GPS: POOR";
        }
        return "NO FIX";
    }

    private function formatSubscreenLock(info as Position.Info?) as String {
        if (info == null || info.position == null || info.accuracy == null) {
            return "NOFX";
        }
        var q = info.accuracy as Position.Quality;
        if (q >= Position.QUALITY_GOOD) {
            return "GOOD";
        } else if (q == Position.QUALITY_USABLE) {
            return "USAB";
        } else if (q == Position.QUALITY_POOR) {
            return "POOR";
        }
        return "NOFX";
    }

    function onUpdate(dc as Graphics.Dc) as Void {
        var w = dc.getWidth();
        var h = dc.getHeight();

        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_BLACK);
        dc.clear();

        var info = getLatestPosition();
        var gpsLabel = formatGpsLabel(info);
        var subLock = formatSubscreenLock(info);
        var subscreen = (WatchUi has :getSubscreen) ? WatchUi.getSubscreen() : null;

        // Top region & Instinct 2 circular sub-screen indicator
        var headerCenterX = w / 2;
        var midTop = 58;
        if (subscreen != null &&
            subscreen.x != null &&
            subscreen.y != null &&
            subscreen.width != null &&
            subscreen.height != null) {
            var subX = subscreen.x as Number;
            var subY = subscreen.y as Number;
            var subW = subscreen.width as Number;
            var subH = subscreen.height as Number;
            headerCenterX = subX / 2;

            var subBottom = subY + subH + 2;
            if (subBottom > midTop) {
                midTop = subBottom;
            }

            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(
                subX + subW / 2,
                subY + subH / 2,
                Graphics.FONT_XTINY,
                subLock,
                Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER
            );
        }

        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(
            headerCenterX,
            8,
            Graphics.FONT_XTINY,
            "SURVEYOS",
            Graphics.TEXT_JUSTIFY_CENTER
        );
        dc.drawText(
            headerCenterX,
            24,
            Graphics.FONT_XTINY,
            gpsLabel,
            Graphics.TEXT_JUSTIFY_CENTER
        );
        dc.drawText(
            headerCenterX,
            40,
            Graphics.FONT_XTINY,
            _syncStatus,
            Graphics.TEXT_JUSTIFY_CENTER
        );

        // Divider below top header / sub-screen band
        dc.drawLine(4, midTop, w - 4, midTop);

        // Brief "MARKED #N" confirmation banner
        var nowSec = Time.now().value();
        var showBanner = (_lastMarkedId != null && nowSec <= _bannerUntilSec);
        if (showBanner) {
            var bannerH = 18;
            var bannerY = midTop + 4;
            dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_WHITE);
            dc.fillRectangle(8, bannerY, w - 16, bannerH);
            dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(
                w / 2,
                bannerY + bannerH / 2,
                Graphics.FONT_XTINY,
                "MARKED #" + (_lastMarkedId as Number).toString(),
                Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER
            );
        }

        // Center queued counter
        var queued = WaypointStore.getPendingCount();
        var countY = showBanner ? (midTop + 26) : (midTop + 14);
        var countFont = (w <= 165) ? Graphics.FONT_SMALL : Graphics.FONT_MEDIUM;
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(
            w / 2,
            countY,
            countFont,
            "QUEUED: " + queued.toString() + " PTS",
            Graphics.TEXT_JUSTIFY_CENTER
        );

        // Last marked coordinates (5 decimal places), or live position preview
        var coordY = countY + 26;
        var coordText = "--.-----, ---.-----";
        if (_lastMarkedLat != null && _lastMarkedLon != null) {
            coordText = (_lastMarkedLat as Double).format("%.5f") + ", " +
                        (_lastMarkedLon as Double).format("%.5f");
        } else if (info != null && info.position != null) {
            var deg = (info.position as Position.Location).toDegrees();
            if (deg.size() >= 2) {
                coordText = (deg[0] as Double).format("%.5f") + ", " +
                            (deg[1] as Double).format("%.5f");
            }
        }
        dc.drawText(
            w / 2,
            coordY,
            Graphics.FONT_XTINY,
            coordText,
            Graphics.TEXT_JUSTIFY_CENTER
        );

        // Bottom control hint
        var hintDividerY = h - 22;
        dc.drawLine(4, hintDividerY, w - 4, hintDividerY);
        dc.drawText(
            w / 2,
            h - 18,
            Graphics.FONT_XTINY,
            "GPS=MARK | UP/MENU=SYNC",
            Graphics.TEXT_JUSTIFY_CENTER
        );
    }
}
