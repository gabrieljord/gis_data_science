import Toybox.Attention;
import Toybox.Lang;
import Toybox.Position;
import Toybox.Time;
import Toybox.WatchUi;

class SurveyMarkerDelegate extends WatchUi.BehaviorDelegate {
    private var _view as SurveyMarkerView;

    function initialize(view as SurveyMarkerView) {
        BehaviorDelegate.initialize();
        _view = view;
    }

    function onKey(keyEvent as WatchUi.KeyEvent) as Boolean {
        var key = keyEvent.getKey();
        if (key == WatchUi.KEY_ENTER) {
            return captureWaypoint();
        } else if (key == WatchUi.KEY_MENU) {
            return openSyncMenu();
        }
        return false;
    }

    function onSelect() as Boolean {
        return captureWaypoint();
    }

    function onMenu() as Boolean {
        return openSyncMenu();
    }

    private function captureWaypoint() as Boolean {
        var info = _view.getLatestPosition();
        if (info == null || info.position == null || info.accuracy == null) {
            _view.setSyncStatus("Wait GPS");
            return true;
        }
        var quality = info.accuracy as Position.Quality;
        if (quality < Position.QUALITY_POOR) {
            _view.setSyncStatus("Wait GPS");
            return true;
        }

        var pos = info.position as Position.Location;
        var coords = pos.toDegrees();
        if (coords.size() < 2) {
            return true;
        }

        var lat = coords[0] as Double;
        var lon = coords[1] as Double;
        var alt = (info.altitude != null) ? (info.altitude as Float) : 0.0f;
        var acc = quality as Number;
        var ts = Time.now().value();

        var assignedId = WaypointStore.addPoint(lat, lon, alt, acc, ts);

        if (Attention has :vibrate) {
            var vibeProfile = [new Attention.VibeProfile(50, 120)] as Array<Attention.VibeProfile>;
            Attention.vibrate(vibeProfile);
        }

        _view.recordMarkedFeedback(assignedId, lat, lon);
        return true;
    }

    private function openSyncMenu() as Boolean {
        var menu = SyncMenuDelegate.buildMenu(_view);
        var delegate = new SyncMenuDelegate(menu, _view);
        WatchUi.pushView(menu, delegate, WatchUi.SLIDE_UP);
        return true;
    }
}
