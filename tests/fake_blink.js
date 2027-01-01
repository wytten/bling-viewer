// Fake Blink backend for tests/activity_harness.html. Loaded right after jQuery and
// before the app's scripts: seeds a saved login, answers $.ajax with canned Blink
// responses, opens the Activity pane and reports what it drew in #test-result.
(function()
{
    var params = new URLSearchParams(location.search);
    var fixtureName = params.get("fixture") || "empty";
    var action = params.get("action");  // "download": play every clip and click the player's download link;
                                        // "signout": click Sign out, then report the login form;
                                        // "cameras": stay on the cameras and report their cards;
                                        // "locations": on Activity, click each location tab;
                                        // "delete": select clips on Activity and delete them;
                                        // "toggles": on the cameras, arm Home and switch Front door's motion off
    var mode = params.get("mode");      // "login": no saved session; check the login form
    var proxy = params.get("proxy");    // "public": bling-proxy.py run with BLING_PUBLIC=1;
                                        // "shared": with BLING_ACCOUNT; "unshared": that, signed in to no Blink account yet
    var lastUser = params.get("lastuser");  // the email this browser last signed in with
    var refresh = params.get("refresh");    // the saved access token has expired, and refreshing it: "flaky": fails
                                            // twice, then works; "rejected": is refused
    var thumb = params.get("thumb");        // Front door's thumbnail
    var report = {fixture: fixtureName, requests: [], toasts: [], errors: [], downloads: [], posts: [], confirms: []};
    window.confirm = function(message) { report.confirms.push(message); return true; };

    // Record downloads (<a download> clicks) instead of saving files.
    var anchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function()
    {
        if(this.hasAttribute("download")) report.downloads.push({name: this.download, href: this.href.split(":")[0]});
        else anchorClick.call(this);
    };

    window.addEventListener("error", function(e) { report.errors.push(String(e.message)); });
    var consoleError = console.error;
    console.error = function() { report.errors.push("console.error: " + JSON.stringify([].slice.call(arguments))); consoleError.apply(console, arguments); };

    var clip = function(id, minutesAgo, name)
    {
        return {
            id: id, created_at: new Date(Date.now() - minutesAgo * 60000).toISOString(),
            updated_at: new Date().toISOString(), deleted: false, device: "camera", device_id: 10,
            device_name: name, network_id: 1, network_name: "Home", type: "video", source: "pir",
            watched: false, partial: false,
            thumbnail: "/api/v2/accounts/1/media/thumb/" + id,
            media: "/api/v2/accounts/1/media/clip/" + id + ".mp4"
        };
    };

    // cloud: page 1 of media/changed (null = HTTP 500); local: Sync Module local storage behaviour.
    var noCloud = {media: []};  // with the defaults below, exactly what Blink returned for an account without cloud clips
    var fixtures = {
        empty: {cloud: noCloud},
        clips: {cloud: {media: [clip(101, 5, "Front door"), clip(102, 60, "Front door"), clip(103, 120, "Laundry")]}},
        deleted: {cloud: {media: [$.extend(clip(104, 5, "Front door"), {deleted: true})]}},
        nomedia: {cloud: {message: "unexpected"}},
        error500: {cloud: null},
        local: {cloud: noCloud, local: "clips"},          // local storage only (the real-world case)
        labelled: {cloud: noCloud, local: "clips", labels: ["Deer", "Human"]},  // Front door, Laundry
        localbusy: {cloud: noCloud, local: "busy"},       // module busy: manifest not ready on first fetch
        localempty: {cloud: noCloud, local: "empty"},
        localfail: {cloud: noCloud, local: "fail"},       // manifest command fails
        mixed: {cloud: {media: [clip(101, 5, "Front door"), clip(103, 120, "Laundry")]}, local: "clips"},
        mixedfail: {cloud: {media: [clip(101, 5, "Front door"), clip(103, 120, "Laundry")]}, local: "clips", deleteFails: true},
        // Two locations; the third ("Barn") has no clips.
        locations: {cloud: {media: [clip(101, 5, "Front door"), $.extend(clip(201, 20, "Dock"), {network_id: 2, network_name: "Cabin"}),
                                    clip(103, 120, "Laundry")]}, local: "clips",
                    networks: [{network_id: 1, name: "Home"}, {network_id: 2, name: "Cabin"}, {network_id: 3, name: "Barn"}]},
        // As Blink's v4 list gives them: a 64-bit id, URLs with the host, and no network_id.
        v4: {cloud: {media: [{id: "1234567890123456789", created_at: new Date(Date.now() - 5 * 60000).toISOString(),
                              deleted: false, device_name: "Laundry", type: "video", source: "pir", clip_length_ms: 30000,
                              thumbnail: "https://rest-u000.immedia-semi.com/api/v4/accounts/1/media/EVM-1/thumbnail/contents",
                              media: "https://rest-u000.immedia-semi.com/api/v4/accounts/1/media/EVM-1/video/contents"},
                             {id: 105, created_at: new Date(Date.now() - 9 * 60000).toISOString(), deleted: false,
                              device_name: "Front door", type: "video", media: null}]}},
        // A Photo Capture video (Blink's source "snapshot"): the day's hourly pictures.
        photocapture: {cloud: {media: [$.extend(clip(101, 60, "Driveway"), {source: "snapshot", created_at: "2026-12-25T18:06:50+00:00"})]}},
        // Page 2 has no clips but a key to page 3, which has one.
        gap: {cloud: {media: [clip(101, 5, "Front door")]},
              pages: {"7713263795521425123": {pagination_key: "222", media: []},
                      "222": {pagination_key: null, media: [clip(102, 60, "Laundry")]}}},
        // Every later page is empty with a new key.
        endless: {cloud: {media: [clip(101, 5, "Front door")]}, endless: true},
        // Arming fails on the Sync Module (the command reports an error).
        armfail: {cloud: noCloud, armFails: true},
        // Names that look like markup.
        markup: {cloud: noCloud, networks: [{network_id: 1, name: "<b>Home</b>",
                 cameras: [{id: 10, name: "<img src=x> R&D 'door'"}, {id: 11, name: "Laundry"}]}]},
        // The location armed.
        armed: {cloud: noCloud, armed: true}
    };
    var fixture = fixtures[fixtureName];
    var mediaPage1 = fixture.cloud;
    var calls = {};
    var count = function(key) { return calls[key] = (calls[key] || 0) + 1; };
    var thumbs = thumb ? {10: thumb} : {};  // a camera's thumbnail timestamp, once Blink has a newer one
    var minutesAgo = function(n) { return new Date(Date.now() - n * 60000).toISOString(); };
    var LS = "/api/v1/accounts/1/networks/1/sync_modules/5/local_storage";

    var localTimes = [minutesAgo(30), minutesAgo(10)];

    var routes = [
        ["GET", /^labels$/, function()
        {
            var labels = {};
            $.each(fixture.labels || [], function(i, label)
            {
                labels["1/" + ["Frontdoor", "Laundry"][i] + "/" + localTimes[i]] = {label: label, score: 0.98, what: label.toLowerCase()};
            });
            return labels;
        }],
        [/\/user$/, {email: "test@example.com", temp_units: "f"}],
        [/\/api\/v1\/camera\/usage$/, {networks: fixture.networks || [{network_id: 1, name: "Home",
            cameras: [{id: 10, name: "Front door"}, {id: 11, name: "Laundry"}]}]}],
        [/\/network\/[23]$/, {devicestatus: []}],
        ["POST", /\/api\/v1\/accounts\/1\/media\/delete$/, function() { return fixture.deleteFails ? {status: 400, body: {message: "nope"}} : {}; }],
        ["POST", new RegExp(LS + "/manifest/77/clip/delete/(\\d+)$"), ""],
        [/\/api\/v3\/accounts\/1\/homescreen$/, {cameras: [{id: 10, name: "Front door", type: "catalina", serial: "A1", network_id: 1, enabled: true},
            {id: 11, name: "Laundry", type: "catalina", serial: "A2", network_id: 1, enabled: false}], owls: [], doorbells: [],
            networks: [{id: 1, name: "Home", armed: !!fixture.armed}],
            sync_modules: fixture.local ? [
                {id: 5, network_id: 1, local_storage_enabled: true, local_storage_compatible: true, local_storage_status: "active"},
                {id: 6, network_id: 2, local_storage_enabled: false, local_storage_compatible: true, local_storage_status: "inactive"}
            ] : [{id: 5, network_id: 1, local_storage_enabled: false, local_storage_compatible: true, local_storage_status: "inactive"}]}],
        // --- Sync Module local storage ---
        ["POST", new RegExp(LS + "/manifest/request$"), function()
        {
            return fixture.local == "fail" ? {id: 899, network_id: 1} : {id: 900, network_id: 1};
        }],
        [/\/network\/1\/command\/899$/, {complete: false, status_code: 999}],
        // --- Arming and motion detection ---
        ["POST", /\/api\/v1\/accounts\/1\/networks\/1\/state\/(arm|disarm)$/, function()
        {
            return {id: fixture.armFails ? 952 : 950, network_id: 1};
        }],
        ["POST", /\/network\/1\/camera\/\d+\/(enable|disable)$/, {id: 951, network_id: 1}],
        [/\/network\/1\/command\/952$/, {complete: true, status_code: 999}],
        [/\/network\/1\/command\/(950|951)$/, function(m)
        {
            return {complete: count("command" + m[1]) > 1, status_code: 908};
        }],
        [/\/network\/1\/command\/(900|901)$/, function(m)
        {
            return {complete: count("command" + m[1]) > 1, status_code: 908};  // not done on the first poll
        }],
        ["GET", new RegExp(LS + "/manifest/request/900$"), function()
        {
            if(fixture.local == "busy" && count("manifest") == 1) return {};
            if(fixture.local == "empty") return {manifest_id: 77, clips: []};
            return {manifest_id: 77, clips: [
                {id: "5001", camera_name: "Frontdoor", created_at: localTimes[0], size: "1048576"},
                {id: "5002", camera_name: "Laundry", created_at: localTimes[1], size: "2097152"}]};
        }],
        ["POST", new RegExp(LS + "/manifest/77/clip/request/(\\d+)$"), {id: 901, network_id: 1}],
        ["GET", new RegExp(LS + "/manifest/77/clip/request/(\\d+)$"), function()
        {
            return new Blob(["fake mp4"], {type: "video/mp4"});
        }],
        [/\/network\/1\/camera\/(\d+)$/, function(m) { return {camera_status: {camera_id: +m[1], network_id: 1,
            thumbnail: thumbs[m[1]] || "1700000000", temperature: 60, battery_voltage: 165, updated_at: new Date().toISOString()}}; }],
        [/\/network\/1$/, {network: {id: 1, name: "Home"}, devicestatus: [{id: 10, name: "Front door", type: "white"}]}],
        // The v4 clip list: page 1, then (its 64-bit pagination_key) an empty last page.
        ["POST", /\/api\/v4\/accounts\/1\/media\?start_time=[^&]+(?:&pagination_key=(\w+))?$/, function(m)
        {
            if(m[1] && fixture.endless) return {pagination_key: String(count("endless") + 1000), page_size: 200, media: []};
            if(m[1]) return $.extend({page_size: 200}, (fixture.pages || {})[m[1]] || {pagination_key: null, media: []});
            if(mediaPage1 === null) return {status: 500, body: {message: "Internal Server Error"}};
            return $.extend({pagination_key: "7713263795521425123", page_size: 200, moment_gap_time: 45, smart_video_descriptions: null}, mediaPage1);
        }],
        ["POST", /^auth\/refresh$/, function()
        {
            if(refresh == "rejected") return {status: 401, body: {message: "bad refresh token"}};
            if(count("refresh") <= 2) return {status: 502, body: {message: "Token request failed (503)"}};
            return {access_token: "new-token", refresh_token: "new-refresh", expires_in: 3600,
                    hardware_id: "00000000-0000-0000-0000-000000000000", tier: "u000", account_id: 1};
        }],
        ["GET", /^auth\/last-login$/, proxy == "public" ? {public: true}
            : /shared/.test(proxy) ? {shared: true} : {email: "test@example.com"}],
        ["POST", /^auth\/account$/, proxy == "unshared" ? {status: 404, body: {message: "Sign in to Blink to share it"}}
            : {access_token: "shared-token", refresh_token: null, expires_in: 3600, email: "test@example.com",
               hardware_id: "00000000-0000-0000-0000-000000000000", tier: "u000", account_id: 1}],
        // A snapshot of Front door: done at once, but Blink sends the old image twice more.
        ["POST", /\/network\/1\/camera\/10\/thumbnail$/, {id: 960, network_id: 1}],
        [/\/network\/1\/command\/960$/, function() { thumbs[10] = "1700000900"; return {complete: true, commands: [{id: 960, network_id: 1, camera_id: 10}]}; }],
        [/\/10\/thumbnail\/thumbnail\.jpg\?ts=1700000900&/, function() { return count("snapshot") > 2 ? "new" : "old"; }],
        [/\/(thumbnail|thumb)\b/, "old"],
        [/\/media\/clip\/|\/video\/contents$/, ""]
    ];

    if(lastUser) localStorage.setItem("bling.lastUser", lastUser);
    if(action == "signout" && sessionStorage.getItem("bling.test.signedOut"))
    {
        mode = "login";  // the reload after Sign out: keep what it left
        report.signedOut = true;
        report.tokenAfterSignOut = JSON.parse(localStorage.getItem("bling.token"));
    }
    else if(mode == "login") localStorage.removeItem("bling.token");
    else localStorage.setItem("bling.token", JSON.stringify({
        user: "test@example.com", access_token: "test-token", refresh_token: "test-refresh",
        hardware_id: "00000000-0000-0000-0000-000000000000", tier: "u000", account_id: 1,
        expires_at: Date.now() + (refresh ? 0 : 3600 * 1000)
    }));

    $.ajax = function(opts)
    {
        var url = opts.url;
        report.requests.push((opts.type || "GET") + " " + url.replace(/^https:\/\/rest-u000\.immedia-semi\.com/, ""));
        if(/delete/.test(url)) report.posts.push({url: url.replace(/^https:\/\/rest-u000\.immedia-semi\.com/, ""), data: opts.data ? JSON.parse(opts.data) : null, raw: opts.data || null});
        var method = (opts.type || "GET").toUpperCase();
        var reply = {status: 404, body: {message: "No fake for " + method + " " + url}};
        for(var i = 0; i < routes.length; i++)
        {
            var route = typeof routes[i][0] == "string" ? routes[i] : [null].concat(routes[i]);  // [method?, regex, reply]
            if(route[0] && route[0] != method) continue;
            var m = url.match(route[1]);
            if(m)
            {
                var r = typeof route[2] == "function" ? route[2](m) : route[2];
                reply = (r && r.status && !(r instanceof Blob)) ? r : {status: 200, body: r};
                break;
            }
        }
        var xhr = {status: reply.status, responseJSON: reply.status == 200 ? undefined : reply.body, setRequestHeader: function() {}};
        if(opts.beforeSend) opts.beforeSend(xhr);
        setTimeout(function()
        {
            // A 64-bit id written as a string above goes out as Blink sends it: a bare number.
            var body = opts.dataType == "text" && typeof reply.body != "string" ? JSON.stringify(reply.body).replace(/"(\d{16,})"/g, "$1") : reply.body;
            if(reply.status == 200) { if(opts.success) opts.success(body); }
            else if(opts.error) opts.error(xhr, "error", "Fake " + reply.status);
        }, 10);
        return {abort: function() {}};
    };

    function waitFor(cond, then, tries)
    {
        tries = tries === undefined ? 400 : tries;
        if(cond()) then();
        else if(tries > 0) setTimeout(function() { waitFor(cond, then, tries - 1); }, 50);
        else { report.errors.push("timed out waiting"); finish(); }
    }

    // WCAG contrast ratio between two CSS colours (text alpha blended over the background).
    function contrast(fg, bg)
    {
        var p = function(c) { return (c.match(/[\d.]+/g) || []).map(Number); };
        var f = p(fg), b = p(bg), a = f.length > 3 ? f[3] : 1;
        f = [0, 1, 2].map(function(i) { return f[i] * a + b[i] * (1 - a); });
        var lum = function(c)
        {
            c = c.map(function(v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
            return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        };
        var l1 = lum(f), l2 = lum(b);
        return Math.round((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) * 100) / 100;
    }

    function finish()
    {
        report.items = $("ul.activity li").length;
        report.clips = $("ul.activity li").map(function() { return $(this).attr("title"); }).get();
        report.kinds = $("ul.activity li .timeVideo .kind").map(function() { return $(this).text(); }).get();
        report.localTiles = $("ul.activity .videoThumbnail.local").length;
        report.selected = $("ul.activity li.selected").attr("title") || null;
        report.thumbnailIcons = $(".videoThumbnail .download").length;
        report.videoSrc = ($(".videoContainer video").attr("src") || "").replace(/^(blob|data):.*/, "$1:...");
        report.tableText = $.trim($(".tableContainer").text());
        report.videoText = $.trim($(".videoContainer").text());
        var empty = $(".content p.empty");
        if(empty.length)
        {
            // Visible = text colour differs from the nearest non-transparent background.
            var bg = "rgba(0, 0, 0, 0)", el = empty[0];
            while(el && /rgba\(0, 0, 0, 0\)|transparent/.test(bg)) { bg = getComputedStyle(el).backgroundColor; el = el.parentElement; }
            if(/rgba\(0, 0, 0, 0\)|transparent/.test(bg)) bg = "rgb(255, 255, 255)";  // nothing painted: the page's default white
            report.emptyColor = getComputedStyle(empty[0]).color;
            report.emptyBackground = bg;
            report.emptyContrast = contrast(report.emptyColor, bg);
        }
        report.contentText = $.trim($(".content").text()).slice(0, 300);
        report.userValue = $("#userInput").val();
        report.userLabelFloats = $("#userInput").closest(".mdl-textfield").hasClass("is-dirty");
        report.focused = document.activeElement && document.activeElement.id;
        report.loginOpen = $("#login").prop("open");
        report.signoutShown = $("#signout").css("display") != "none";
        report.rememberHidden = $("#login .remember").closest("label")[0].style.display == "none";
        report.rememberLabel = $("#login .remember").closest("label").find(".mdl-checkbox__label").text();
        var pre = document.createElement("pre");
        pre.id = "test-result";
        pre.textContent = JSON.stringify(report);
        document.body.appendChild(pre);
    }

    $(function()
    {
        if(mode == "login")
        {
            // Done when the email is filled in, or (public, nothing saved here) remember is relabelled,
            // or (shared) the proxy has said it has no account yet.
            waitFor(function() { return $("#userInput").val() || /browser/.test($("#login .remember").closest("label").text())
                                        || report.requests.indexOf("POST auth/account") >= 0; },
                    function() { setTimeout(finish, 300); }, 60);
            return;
        }
        if(refresh == "rejected")
        {
            // Long enough for a retry, which there shouldn't be.
            setTimeout(function() { report.token = JSON.parse(localStorage.getItem("bling.token")); finish(); }, 5000);
            return;
        }
        if(action == "toggles")
        {
            var arm = function() { return $(".content .tabs li").eq(1).find(".arm"); };
            var motion = function(id) { return $("#card" + id + " .motion-button"); };
            var state = function()
            {
                return {
                    armed: arm().hasClass("armed"), armTitle: arm().attr("title"),
                    frontDoor: motion(10).find(".action").hasClass("fa-bell"), frontDoorTitle: motion(10).attr("data-tip"),
                    laundry: motion(11).find(".action").hasClass("fa-bell"),
                    activeTab: $(".content .tabs li.active").text()
                };
            };
            waitFor(function() { return arm().length && motion(10).is(":visible") && motion(11).is(":visible") && $("#toast")[0].MaterialSnackbar; }, function()
            {
                $("#toast")[0].MaterialSnackbar.showSnackbar = function(d) { report.toasts.push(d.message); };
                report.before = state();
                arm().click();
                motion(10).click();
                report.busy = {arm: arm().hasClass("busy"), motion: !!motion(10).attr("disabled")};
                waitFor(function() { return !arm().hasClass("busy") && !motion(10).attr("disabled"); }, function()
                {
                    report.after = state();
                    report.changes = report.requests.filter(function(r) { return /^POST .*\/(state|cameras|camera)\//.test(r); });
                    finish();
                });
            });
            return;
        }
        if(action == "refresh")
        {
            // Motion gives Front door a new thumbnail; coming back to the tab refreshes the cards
            // (mode "tab": picking a location tab does; "click": clicking the countdown does;
            // "hidden": Front door's card isn't shown).
            var thumbFetches = function(id) { return report.requests.filter(function(r) { return r.indexOf("/" + id + "/thumbnail/thumbnail.jpg") >= 0; }); };
            waitFor(function() { return thumbFetches(10).length && thumbFetches(11).length && $("#toast")[0].MaterialSnackbar; }, function()
            {
                $("#toast")[0].MaterialSnackbar.showSnackbar = function(d) { report.toasts.push(d.message); };
                var before = report.requests.length;
                thumbs[10] = "1700000600";
                report.countdownBefore = $("#refresh-countdown").text();
                if(mode == "hidden") $("#card10").hide();
                if(mode == "tab") $(".content .tabs li").eq(1).click();
                else if(mode == "click") $("#refresh-countdown").click();
                else document.dispatchEvent(new Event("visibilitychange"));
                var dot = function() { return $(".camera.checking").map(function() { return getComputedStyle($(this).find(".mdl-card__title")[0], "::before").backgroundColor; }).get(); };
                report.dotsDuring = dot();
                report.countdownAfter = $("#refresh-countdown").text();
                setTimeout(function() { report.dotsAt700ms = dot(); }, 700);  // answered by then, still lit
                setTimeout(function()
                {
                    report.dotsAfter = dot();
                    var after = report.requests.slice(before);
                    report.statusRequests = after.filter(function(r) { return /\/network\/1\/camera\/\d+$/.test(r); }).sort();
                    report.thumbRequests = after.filter(function(r) { return /thumbnail\.jpg/.test(r); });
                    report.snapshots = after.filter(function(r) { return /^POST/.test(r); });
                    finish();
                }, 1300);
            });
            return;
        }
        if(action == "snapshot")
        {
            var card = function() { return $("#card10"); };
            waitFor(function() { return /base64/.test(card().find(".mdl-card__title").css("background-image")) && $("#toast")[0].MaterialSnackbar; }, function()
            {
                $("#toast")[0].MaterialSnackbar.showSnackbar = function(d) { report.toasts.push(d.message); };
                card().find(".thumbnail-button").click();
                waitFor(function() { return !card().find(".thumbnail-button").attr("disabled"); }, function()
                {
                    report.image = atob(card().find(".mdl-card__title").css("background-image").match(/base64,([^'")]*)/)[1]);
                    report.snapshotFetches = report.requests.filter(function(r) { return /ts=1700000900&/.test(r); }).length;
                    finish();
                });
            });
            return;
        }
        if(action == "keeptab")
        {
            // Pick a location on the cameras page, go to Activity and back: the tab stays chosen.
            var active = function(sel) { return $(sel + " .tabs li.active").text(); };
            waitFor(function() { return $(".content .tabs li").length >= 4 && $(".drawer .navigation a[title=Activity]").length; }, function()
            {
                $(".content .tabs li").filter(function() { return $(this).text() == "Cabin"; }).click();
                report.camerasPicked = active(".content");
                $(".drawer .navigation a[title=Activity]").click();
                waitFor(function() { return $(".activityPage .tabs li").length >= 4 && $(".videoContainer").text().indexOf("Loading clips") < 0; }, function()
                {
                    setTimeout(function()
                    {
                        report.activityTab = active(".activityPage");
                        report.activityShown = $("ul.activity li").not(".filtered").map(function() { return $(this).attr("title").split(" – ")[0]; }).get();
                        $(".activityPage .tabs li").filter(function() { return $(this).text() == "Barn"; }).click();
                        $("#dashboard").click();
                        waitFor(function() { return $(".content .tabs li").length >= 4; }, function()
                        {
                            report.camerasBack = active(".content");
                            finish();
                        });
                    }, 300);
                });
            });
            return;
        }
        if(action == "record")
        {
            // Front door's live view stood in for by a canvas stream (no HLS here); record it
            // for a moment and report the download (mode "canvas": as a browser without
            // HTMLMediaElement.captureStream, like Safari).
            if(mode == "canvas") delete HTMLMediaElement.prototype.captureStream;
            var card = function() { return $("#card10"); };
            var button = function() { return card().find(".record-button"); };
            waitFor(function() { return card().length && $("#toast")[0].MaterialSnackbar; }, function()
            {
                $("#toast")[0].MaterialSnackbar.showSnackbar = function(d) { report.toasts.push(d.message); };
                report.shownBeforeLive = button().is(":visible");
                var source = document.createElement("canvas");
                source.width = 320; source.height = 180;
                var paint = source.getContext("2d"), frame = 0;
                var painter = setInterval(function() { paint.fillStyle = frame++ % 2 ? "red" : "blue"; paint.fillRect(0, 0, 320, 180); }, 33);
                var video = card().find("video");
                video.show();
                video[0].muted = true;
                video[0].srcObject = source.captureStream(30);
                video[0].play();
                button().show();
                waitFor(function() { return video[0].videoWidth > 0; }, function()
                {
                    button().click();
                    report.recording = {title: button().attr("data-tip"), stop: button().find(".action").hasClass("fa-stop")};
                    setTimeout(function()
                    {
                        button().click();
                        waitFor(function() { return report.downloads.length || report.toasts.length; }, function()
                        {
                            clearInterval(painter);
                            report.stopped = {title: button().attr("data-tip"), circle: button().find(".action").hasClass("fa-circle")};
                            finish();
                        });
                    }, 1500);
                });
            });
            return;
        }
        if(action == "cameras")
        {
            waitFor(function() { return $(".demo-card-square").length >= 2 && $("#camera_slider")[0].MaterialSlider; }, function()
            {
                setTimeout(function()
                {
                    var grid = $("#networkContainer .cameraContainer");
                    report.gridWidth = grid.width();
                    report.crumbs = $(".crumbs:visible").map(function() { return $(this).text() + " " + $(this).find("a").attr("href"); }).get();
                    var home = $(".crumbs:visible a")[0], at = home.getBoundingClientRect();
                    report.crumbClickable = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2) === home;
                    report.pageOverflows = document.documentElement.scrollHeight > window.innerHeight;
                    report.titles = $(".demo-card-square .mdl-card__title-text").map(function() { return $(this).text(); }).get();
                    report.tabNames = $(".content .tabs li").map(function() { return $(this).text(); }).get();
                    report.markup = $(".demo-card-square img, .content .tabs b").length;
                    // The tray: at the bottom of the window, countdown left, card size right;
                    // scrolled to the end, the last card stops above it.
                    var content = $(".content")[0];
                    content.scrollTop = content.scrollHeight;
                    var rect = function(el) { return el.getBoundingClientRect(); };
                    var tray = rect($("#tray")[0]);
                    report.tray = {top: Math.round(tray.top), bottom: Math.round(tray.bottom), windowHeight: window.innerHeight,
                                   overflows: content.scrollHeight > content.clientHeight,
                                   lastCardBottom: Math.round(rect($(".demo-card-square").last()[0]).bottom),
                                   countdownLeftOfSize: rect($("#refresh-countdown")[0]).right < rect($("#card-size")[0]).left,
                                   countdownText: $("#refresh-countdown").text()};
                    content.scrollTop = 0;
                    report.cards = $(".demo-card-square").map(function()
                    {
                        var r = this.getBoundingClientRect();
                        return {left: Math.round(r.left - grid.offset().left - parseFloat(grid.css("padding-left"))), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height)};
                    }).get();
                    report.sliderValue = Number($("#camera_slider").val());
                    var cardWidth = function() { return Math.round($(".demo-card-square")[0].getBoundingClientRect().width); };
                    $("#camera_slider").val(420).change();
                    report.widthAfterSlider = cardWidth();
                    $(window).trigger("resize");
                    setTimeout(function()
                    {
                        report.widthAfterResize = cardWidth();
                        var slider = $("#camera_slider");
                        report.sliderMax = Number(slider.attr("max"));
                        slider.val(slider.attr("max")).change();
                        report.widthAtSliderEnd = cardWidth();
                        report.gridWidthAtSliderEnd = $("#networkContainer .cameraContainer").width();
                        // Narrow the content as a smaller window would.
                        $(".layout > .content").css("width", "400px");
                        setTimeout(function()
                        {
                            report.widthNarrowed = cardWidth();
                            report.gridWidthNarrowed = $("#networkContainer .cameraContainer").width();
                            finish();
                        }, 300);
                    }, 300);
                }, 500);
            });
            return;
        }
        waitFor(function() { return $(".drawer .navigation a[title=Activity]").length && $("#toast")[0].MaterialSnackbar; }, function()
        {
            var snackbar = $("#toast")[0].MaterialSnackbar;
            snackbar.showSnackbar = function(d) { report.toasts.push(d.message); };
            $(".drawer .navigation a[title=Activity]").click();
            // Done when loading has finished and a clip is playing, a message is shown, or an error was toasted.
            waitFor(function()
            {
                var text = $(".videoContainer").text();
                return text.indexOf("Loading clips") < 0 && text.indexOf("Fetching clip") < 0 &&
                       ($(".videoContainer video").length || $(".content p.empty").length || report.toasts.length);
            }, function()
            {
                if(action == "signout")
                {
                    if(!$("#signout").is(":visible")) { report.errors.push("Sign out not shown"); finish(); return; }
                    sessionStorage.setItem("bling.test.signedOut", "1");
                    $("#signout").click();  // reloads the page
                    return;
                }
                if(action == "deleteone")
                {
                    report.firstNetwork = $("ul.activity li").eq(0).attr("data-network");
                    $("ul.activity li").eq(0).find(".pick").click();
                    $(".clipTools .deleteClips").click();
                    waitFor(function() { return !$(".clipTools .deleteClips").hasClass("busy"); }, function() { setTimeout(finish, 300); });
                    return;
                }
                if(action == "kinds")
                {
                    // Tick Deer, then Human, then untick Deer; what's shown and picked, and how the boxes look.
                    var state = function()
                    {
                        var names = function(lis) { return lis.map(function() { return $(this).attr("title").split(" – ")[0]; }).get(); };
                        return {shown: names($("ul.activity li").not(".filtered")),
                                picked: names($("ul.activity li").filter(function() { return $(this).find(".pick").prop("checked"); })),
                                ticked: $(".clipKinds input:checked").map(function() { return this.value; }).get(),
                                all: $(".clipTools .selectAll").prop("checked"), some: $(".clipTools .selectAll").prop("indeterminate")};
                    };
                    report.kindBoxes = $(".clipKinds input").map(function() { return this.value + (this.disabled ? " off" : ""); }).get();
                    $(".clipKinds input[value=Deer]").click();
                    report.deer = state();
                    $(".clipKinds input[value=Human]").click();
                    report.both = state();
                    $(".clipKinds input[value=Deer]").click();
                    report.human = state();
                    $(".clipTools .deleteClips").click();
                    waitFor(function() { return !$(".clipTools .deleteClips").hasClass("busy"); }, function()
                    {
                        $(".clipTools .selectAll").click();  // All unticks the kinds and shows every clip
                        report.all = state();
                        setTimeout(finish, 300);
                    });
                    return;
                }
                if(action == "delete")
                {
                    var tools = function()
                    {
                        var all = $(".clipTools .selectAll");
                        return {all: all.prop("checked"), some: all.prop("indeterminate"),
                                button: $.trim($(".clipTools .deleteClips").text()), disabled: $(".clipTools .deleteClips").prop("disabled")};
                    };
                    var titles = function() { return $("ul.activity li").map(function() { return $(this).attr("title").split(" – ")[0] + ($(this).hasClass("selected") ? "*" : ""); }).get(); };
                    report.toolsAtStart = tools();
                    $(".clipTools .selectAll").prop("checked", true).change();
                    report.toolsAllPicked = tools();
                    $(".clipTools .selectAll").prop("checked", false).change();
                    // Pick the playing cloud clip (Front door, newest) and the local Laundry clip.
                    var lis = $("ul.activity li");
                    var before = titles();
                    lis.eq(0).find(".pick").click();
                    lis.eq(1).find(".pick").click();
                    report.selectedUnchangedByPick = JSON.stringify(titles()) == JSON.stringify(before);
                    report.toolsTwoPicked = tools();
                    $(".clipTools .deleteClips").click();
                    waitFor(function() { return !$(".clipTools .deleteClips").hasClass("busy"); }, function()
                    {
                        setTimeout(function()
                        {
                            report.remaining = titles();
                            report.toolsAfter = tools();
                            finish();
                        }, 300);
                    });
                    return;
                }
                if(action == "locations")
                {
                    report.tabs = $(".activityPage .tabs li").map(function() { return $(this).text(); }).get();
                    var shown = function() { return $("ul.activity li").not(".filtered").map(function() { return $(this).attr("title").split(" – ")[0]; }).get(); };
                    report.locations = {};
                    var tabs = $(".activityPage .tabs li");
                    var next = function(i)
                    {
                        if(i >= tabs.length) { finish(); return; }
                        tabs.eq(i).click();
                        setTimeout(function()
                        {
                            report.locations[tabs.eq(i).text()] = {
                                clips: shown(), selected: $("ul.activity li.selected").not(".filtered").attr("title") || null,
                                message: $.trim($(".content p.empty").text())};
                            next(i + 1);
                        }, 300);
                    };
                    setTimeout(function() { next(1); }, 300);
                    return;
                }
                if(action == "picture")
                {
                    // A real clip in place of the fake one (the test makes tests/picture.mp4):
                    // where the download link sits on its picture.
                    waitFor(function() { return $(".videoContainer video").length; }, function()
                    {
                        var video = $(".videoContainer video")[0];
                        video.src = "tests/picture.mp4";
                        waitFor(function() { return video.videoWidth; }, function()
                        {
                            setTimeout(function()  // after the app's loadedmetadata handler
                            {
                                var v = video.getBoundingClientRect(), a = $(".videoContainer a.download")[0].getBoundingClientRect();
                                report.picture = {video: {left: v.left, top: v.top, width: v.width, height: v.height},
                                                  videoWidth: video.videoWidth, videoHeight: video.videoHeight,
                                                  link: {top: a.top, right: a.right}};
                                finish();
                            }, 100);
                        });
                    });
                    return;
                }
                if(action == "clock")
                {
                    var at = function(t) { return blink.views.ActivityView.prototype.pictureTime("2026-12-25T18:06:50+00:00", t, 28.45).valueOf(); };
                    report.clockTimes = [at(0), at(1.1), at(1.2), at(28.4), at(28.45)];
                    report.clocks = $(".videoContainer .clock").length;
                    finish();
                    return;
                }
                if(action != "download") { setTimeout(finish, 300); return; }
                report.requestsBeforeDownload = report.requests.length;
                var clips = $("ul.activity li");
                var next = function(i)
                {
                    if(i >= clips.length || report.toasts.length) { setTimeout(finish, 300); return; }
                    clips.eq(i).click();  // swaps the player for a progress bar at once
                    waitFor(function() { return $(".videoContainer a.download").length || report.toasts.length; }, function()
                    {
                        var link = $(".videoContainer a.download")[0];
                        if(link) link.click();
                        next(i + 1);
                    });
                };
                next(0);
            });
        });
    });
})();
