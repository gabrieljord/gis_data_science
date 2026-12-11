import Toybox.Application;
import Toybox.Lang;
import Toybox.Position;
import Toybox.WatchUi;

class SurveyMarkerApp extends Application.AppBase {
    private var _view as SurveyMarkerView? = null;

    function initialize() {
        AppBase.initialize();
    }

    function onStart(state as Dictionary?) as Void {
        Position.enableLocationEvents(Position.LOCATION_CONTINUOUS, method(:onPosition));
    }

    function onStop(state as Dictionary?) as Void {
        Position.enableLocationEvents(Position.LOCATION_DISABLE, method(:onPosition));
    }

    function onPosition(info as Position.Info) as Void {
        if (_view != null) {
            (_view as SurveyMarkerView).onPosition(info);
        }
    }

    function getInitialView() as [Views] or [Views, InputDelegates] {
        var view = new SurveyMarkerView();
        _view = view;
        var delegate = new SurveyMarkerDelegate(view);
        return [view, delegate];
    }
}
