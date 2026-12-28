// Start-up: loaded last, after every other script (index.html keeps no inline
// script, so its Content-Security-Policy can do without 'unsafe-inline').

// When served by bling-proxy.py, route cross-origin requests through it
// ("<dir>/https://host/path") so CORS is handled without --disable-web-security.
// The proxy's own URLs are relative to the page too, so the viewer works both at
// the root (bling.sh) and under a path such as /blink/ behind a reverse proxy.
var proxyBase = location.pathname.replace(/[^\/]*$/, "");
$.ajaxPrefilter(function( options, originalOptions, jqXHR ){
    if (/^https?:$/.test(location.protocol) && /^https?:\/\//.test(options.url)
        && options.url.indexOf(location.origin + "/") !== 0) {
        options.url = proxyBase + options.url;
        // Blink's token goes to the proxy as X-Blink-Authorization, leaving
        // Authorization free for basic auth on a reverse proxy in front of it.
        var set = jqXHR.setRequestHeader;
        jqXHR.setRequestHeader = function(name, value) {
            return set.call(this, /^authorization$/i.test(name) ? "X-Blink-Authorization" : name, value);
        };
    }
});

// Under a path it is one page of a site: show the way back to the site's home page. The
// sign-in dialog has breadcrumbs too, since nothing behind it can be clicked.
if(proxyBase !== "/")
{
    $(".crumbs").prop("hidden", false);
    $("body").addClass("has-crumbs");
}

// Short git commit id of the viewer, from bling-proxy.py
$.get("version", function(v){ $("#version .number").text(v); });

var server = "immedia-semi.com";
var credentials = {region: "", token: ""};
// camera id -> {type: Blink product type ("catalina", "owl", ...), serial, enabled (motion detection)}, filled from homescreen
var cameraInfo = $.Deferred();
// the full homescreen response (sync_modules etc.), {} if it failed
var homescreenData = $.Deferred();

var g_user;

var initializeConfig = initializeConfig || [];
initializeConfig.push("login");
initializeConfig.push("board");
initializeConfig.push("camera");

(function()
{
    new blink.helpers.Initializer();
})();
