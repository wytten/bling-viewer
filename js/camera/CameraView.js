(function(views)
{
    var self;
    
    function CameraView(presenter)
    {
        self = this;
        this.presenter = presenter;
    }

    Object.defineProperties(CameraView.prototype,
    {
        init : {
            value: function()
            {
                
            },
            enumerable: false
        },
        load : {
            value: function(data)
            {
                var card = $("<div/>", {id: "card" + data.camera_id, class: "camera network-" + data.network_id + " demo-card-square mdl-card mdl-shadow--2dp"});
                
                var loading = "<div class='mdl-spinner mdl-spinner--single-color mdl-js-spinner is-active'></div>";
                
                var title = $("<div/>", {class: "mdl-card__title mdl-card--expand", html: loading + "<span class='taken'></span><h2 class='mdl-card__title-text'>" + data.name + "</h2>"});
                var text = $("<div/>", {class: "mdl-card__supporting-text", html: "<div class='description'></div><div class='icons'></div>"});
                var actions = $("<div/>", {class: "mdl-card__actions mdl-card--border", 
                                            html: "<a class='thumbnail-button mdl-button mdl-button--colored mdl-js-button mdl-js-ripple-effect' title='Take a new snapshot'>" +
                                                    "<i class='action fas fa-camera'></i>" + 
                                                    "</a>" +
                                                    "<a class='live-view-button mdl-button mdl-button--colored mdl-js-button mdl-js-ripple-effect' title='Start live view'>" +
                                                    "<i class='action fas fa-eye'></i>" +
                                                    "</a>" +
                                                    "<a class='record-button mdl-button mdl-button--colored mdl-js-button mdl-js-ripple-effect' title='Record live view'>" +
                                                    "<i class='action fas fa-circle'></i>" +
                                                    "</a>" +
                                                    "<a class='motion-button mdl-button mdl-button--colored mdl-js-button mdl-js-ripple-effect'>" +
                                                    "<i class='action fas fa-bell'></i>" +
                                                    "</a>" +
                                                    "<a class='more-info-button mdl-button mdl-button--colored mdl-js-button mdl-js-ripple-effect' title='More info'>" +
                                                    "<i class='action fas fa-ellipsis-h'></i>" + 
                                                    "</a><video controls></video>"                                                    
                                            });
                                            
                actions.find(".thumbnail-button").click(function(){self.requestThumbnail(data);});
                actions.find(".live-view-button").click(function(){self.clickLiveView(data);});
                actions.find(".more-info-button").click(function(){self.clickMoreInfo(data);});
                // only while live view plays (hidden from script: the CSP blocks style attributes)
                actions.find(".record-button").hide().click(function(){self.clickRecord(data);});
                // hidden until showMotion knows its state (from script: the CSP blocks style attributes)
                actions.find(".motion-button").hide().click(function(){self.clickMotion(data);});
                
                var advancedData = "<ul>" + 
                                    "<li><span>Serial number:</span> " + data.serial + "</li>" +
                                    "<li><span>Ip: </span>" + data.ip_address + "</li>" +
                                    "<li><span>MAC: </span>" + data.mac + "</li>" +
                                    "<li><span>Battery voltage: </span>" + data.battery_voltage + "</li>" +
                                    "<li><span>Wifi strength: </span>" + data.wifi_strength + "</li>" +
                                    "<li><span>Firmware version: </span>" + data.fw_version + "</li>" +
                                    "<li><span>Created: </span>" + data.created_at + "</li>" +
                                    "</ul>";
                
                var advanced = $("<div/>", {class: "advanced", html: advancedData});
                
                title.appendTo(card);
                advanced.appendTo(card);
                text.appendTo(card);
                actions.appendTo(card);
                
                card.data("camera", data);  // for the auto-refresh
                self.updateContent(card, data);
                self.getThumbnail(card, data);
                cameraInfo.done(function(info) { self.showMotion(card, (info[data.camera_id] || {}).enabled); });
                
                // In order of location, then name, wherever its reply lands among the others.
                if(selectedNetwork !== null && +data.network_id !== +selectedNetwork) card.hide();  // another location's tab is shown
                card.data("sort", [(self.networkNames || {})[data.network_id] || "", data.name || ""]);
                var after = $("#networkContainer .cameraContainer .camera").filter(function()
                {
                    return self.compareCards($(this).data("sort"), card.data("sort")) > 0;
                }).first();
                if(after.length) card.insertBefore(after);
                else card.appendTo($("#networkContainer").find(".cameraContainer"));
                self.fitCards();
                
                componentHandler.upgradeDom();
            },
            enumerable: false
        },
        // Compare two cards' [location name, camera name].
        compareCards : {
            value: function(a, b)
            {
                a = a || ["", ""];
                b = b || ["", ""];
                return compareNames(a[0], b[0]) || compareNames(a[1], b[1]);
            },
            enumerable: false
        },
        // Size every card to width px (the height keeps the image's proportions).
        sizeCards : {
            value: function(width)
            {
                var card = $(".demo-card-square");
                card.css("width", width + "px");
                card.css("height", (width * 0.564375 + 101.4) + "px");
            },
            enumerable: false
        },
        // Size the cards to the content, again whenever its width changes: until the slider
        // is moved, two across (one if two would be narrower than 320px); after, the
        // slider's size. Never wider than the content; the slider's far end is that width.
        fitCards : {
            value: function()
            {
                var grid = $("#networkContainer .cameraContainer");
                if(!grid.length) return;
                var gap = 10;  // each card's margin-right
                var avail = grid.width();
                var full = Math.floor(avail - gap);
                var width = self.cardWidth ? Math.min(self.cardWidth, full)
                          : Math.floor(avail / (avail >= 2 * (320 + gap) ? 2 : 1) - gap);
                self.sizeCards(width);
                // Steps of 50 from 320: the last one at or past full, which then means full.
                var slider = $("#camera_slider");
                slider.attr("max", 320 + Math.max(0, Math.ceil((full - 320) / 50)) * 50);
                if(!self.cardWidth && slider[0] && slider[0].MaterialSlider) slider[0].MaterialSlider.change(width);
            },
            enumerable: false
        },
        updateContent : {
            value: function(card, data)
            {
                var icons = "";

                if(data.ac_power)
                {
                    icons += "<i class='fas fa-plug' title='Plugged'></i>";
                }
                else
                {
                    var batteryTitle = "Voltage " + data.battery_voltage + (data.battery_check_time ? " (" + moment(data.battery_check_time).fromNow() + ")" : "");
                    // Blink sends no battery state, only a voltage: about 165 on fresh batteries.
                    var level = data.battery_voltage > 125 ? "full" : "quarter";
                    icons += "<i class='fas fa-battery-" + level + "' title='" + batteryTitle + "'></i>";
                }
                    
                var temperature;
                
                if(g_user.temp_units == "c")
                {
                    temperature = round(((5/9) * (data.temperature - 32)) , 1);
                    temperature += "ºC";
                }
                else
                {
                    temperature = data.temperature + "ºF";
                    
                    temperature += "(" + round(((5/9) * (data.temperature - 32)) , 1);
                    temperature += "ºC)";
                }
                    
                var description = temperature + " - Updated ";

                description += moment(data.updated_at).fromNow();
               
                card.find(".description").html(description);
                card.find(".icons").html(icons);
                card.find(".mdl-button").attr("disabled", false);
            },
            enumerable: false
        },
        onNetworks : {
            value: function(data)
            {
                self.onDashboard(data);
                
                $("#dashboard").click(function(evt)
                {
                    $(this).addClass("selected").siblings().removeClass("selected");
                    self.onDashboard(data);
                    evt.preventDefault();
                });
            },
            enumerable: false
        },
        onDashboard : {
            value: function(data)
            {   
                self.initContent();
                
                var ul = $("<ul/>", {html: "", class: "tabs"});
                
                $("<li/>", {html: "All", class: "active"}).click(function()
                {
                    $(this).addClass("active").siblings().removeClass("active");
                    selectedNetwork = null;
                    
                    $(".content").find(".camera").show();
                    self.refresh();  // the cards now shown
                    
                }).appendTo(ul);
                
                $("<div id='networkContainer'><div class='cameraContainer mdl-grid'></div></div>").insertBefore($("#tray"));
                self.startRefresh();
                
                ul.prependTo($(".content"));
                
                // The locations by name (their addresses), as the All tab orders the cards.
                var networks = (data.networks || []).slice().sort(function(a, b) { return compareNames(a.name, b.name); });
                self.networkNames = {};
                $.each(networks, function(i, n) { self.networkNames[n.network_id] = n.name || ""; });

                $.each( networks, function( key, value )
                {
                    $("<li/>", {html: value.name, "data-network": value.network_id}).click(function()
                    {
                        $(this).addClass("active").siblings().removeClass("active");
                        selectedNetwork = value.network_id;
                        
                        $(".content").find(".camera").hide();
                        $(".content").find(".network-" + value.network_id).show();
                        self.refresh();  // the cards now shown
                        
                    }) .appendTo(ul);
                    
                    self.addArmToggle(ul.children().last(), value.network_id);
                    self.onNetwork(value);
                });

                // The location chosen last, here or on the activity page (if it still exists).
                ul.children().filter(function() { return selectedNetwork !== null && +$(this).attr("data-network") === +selectedNetwork; }).click();
            },
            enumerable: false
        },
        // A lock in the location's tab: closed when armed; clicking it arms or disarms.
        // Not shown if Blink's homescreen didn't say.
        addArmToggle : {
            value: function(tab, networkId)
            {
                homescreenData.done(function(home)
                {
                    var network = $.grep(home.networks || [], function(n) { return n.id == networkId; })[0];
                    if(!network || network.armed === undefined) return;

                    var icon = $("<i/>", {class: "arm fas"}).appendTo(tab);
                    self.showArmed(icon, network.armed);
                    icon.click(function(evt)
                    {
                        evt.stopPropagation();  // not a click on the tab
                        if(icon.hasClass("busy")) return;
                        var armed = !network.armed;
                        icon.addClass("busy");
                        self.presenter.setArmed(networkId, armed, function(ok)
                        {
                            if(ok) network.armed = armed;
                            icon.removeClass("busy");
                            self.showArmed(icon, network.armed);
                        });
                    });
                });
            },
            enumerable: false
        },
        showArmed : {
            value: function(icon, armed)
            {
                icon.toggleClass("armed", armed).toggleClass("fa-lock", armed).toggleClass("fa-lock-open", !armed)
                    .attr("title", armed ? "Armed: click to disarm" : "Disarmed: click to arm");
            },
            enumerable: false
        },
        // The motion detection button: a bell when on, crossed out when off; hidden if Blink didn't say.
        showMotion : {
            value: function(card, enabled)
            {
                var button = card.find(".motion-button");
                if(enabled === undefined) { button.hide(); return; }
                button.show().toggleClass("off", !enabled)
                      .attr("title", enabled ? "Motion detection on: click to turn off" : "Motion detection off: click to turn on");
                button.find(".action").toggleClass("fa-bell", enabled).toggleClass("fa-bell-slash", !enabled);
            },
            enumerable: false
        },
        clickMotion : {
            value: function(data)
            {
                cameraInfo.done(function(info)
                {
                    var camera = info[data.camera_id];
                    if(!camera || camera.busy) return;  // busy: not the button's disabled, which a snapshot clears
                    var enabled = !camera.enabled;
                    camera.busy = true;
                    $("#card" + data.camera_id).find(".motion-button").attr("disabled", true);
                    self.presenter.setMotion(data.network_id, data.camera_id, enabled, function(ok)
                    {
                        camera.busy = false;
                        if(ok) camera.enabled = enabled;
                        var card = $("#card" + data.camera_id);  // the dashboard may have been redrawn since
                        card.find(".motion-button").attr("disabled", false);
                        self.showMotion(card, camera.enabled);
                    });
                });
            },
            enumerable: false
        },
        onNetwork : {
            value: function(data)
            {
                $.each( data.cameras, function( key, value2 )
                {
                    self.presenter.getCamera(data.network_id, value2.id, value2.name, self.load);
                });
            },
            enumerable: false
        },
        onOwls : {
            value: function(cameras)
            {
                $.each( cameras, function( key, value2 )
                {
                    self.presenter.getCamera(value2.network_id, value2.id, value2.name, self.load);
                });
            },
            enumerable: false
        },
        initContent : {
            value: function(card, data)
            {
                $(".content").html("");
                    
                var slider = $("<input/>", {class: "mdl-slider mdl-js-slider", type: "range", id: "camera_slider", title: "Card size", min: "320", max: "800", value: self.cardWidth || "320", step:"50"});
                var sizer = $("<div/>", {id: "card-size"});
                $("<label/>", {for: "camera_slider", text: "Card size"}).appendTo(sizer);
                slider.appendTo(sizer);
                // The tray along the bottom: the auto-refresh's next check, and the card size.
                // The cards go above it (#networkContainer is put before it), never under it.
                var tray = $("<div/>", {id: "tray"}).appendTo($(".content"));
                $("<div/>", {id: "refresh-countdown", title: "Check now"}).appendTo(tray).click(function() { self.refresh(); });
                sizer.appendTo(tray);
                slider.change(function()
                {
                    self.cardWidth = Number($(this).val());  // chosen: stop fitting two across
                    self.fitCards();
                });
                
                componentHandler.upgradeDom();

                // .content narrows when its scrollbar appears, as well as with the window.
                if(!self.resizeObserver && window.ResizeObserver)
                {
                    self.resizeObserver = new ResizeObserver(function() { self.fitCards(); });
                    self.resizeObserver.observe($(".content")[0]);
                }
            },
            enumerable: false
        },
        // fresh: past the browser's cache. accept(image): false to not show it (yet).
        getThumbnail : {
            value: function(card, data, onError, fresh, accept)
            {
                self.presenter.getThumbnail(data, function(thumbnail)
                {
                    if(accept && !accept(thumbnail)) return;
                    card.data("thumbnail", data.thumbnail);  // the auto-refresh fetches it again only when this changes
                    card.data("image", thumbnail);
                    var image = card.find(".mdl-card__title");
                    image.css("background-image", "url('data:image/png;base64," + thumbnail + "')");
                    image.css("background-size", "cover");
                    image.css("background-repeat", "no-repeat");
                    
                    image.find(".mdl-spinner").hide();
                    self.showTaken(card, data.thumbnail);
                }, onError, fresh);
            },
            enumerable: false
        },
        // When the picture was taken, on it: Blink's thumbnail field is that time (in seconds),
        // or a path with it as ts=. A legacy path has none, so nothing is shown.
        showTaken : {
            value: function(card, thumbnail)
            {
                var m = /^(\d+)$|[?&]ts=(\d+)/.exec(String(thumbnail || ""));
                var label = card.find(".taken");
                if(!m) { label.text("").removeAttr("title data-time"); return; }
                var time = moment.unix(+(m[1] || m[2]));
                label.text(time.format(time.isSame(moment(), "day") ? "LTS" : "lll"))
                     .attr({title: "Taken " + time.format("LLLL"), "data-time": time.valueOf()});
            },
            enumerable: false
        },
        // While the cameras page is open and its tab visible: every minute, and on coming back
        // to the tab, ask Blink for each camera's status. Its thumbnail is fetched again only if
        // Blink has a new one (after motion, say); no snapshot is taken, so no camera is woken.
        // Only cards shown (on the location tab picked), of an armed location (as the lock in its
        // tab shows it) with motion detection on: the only ones Blink records motion for. Cards
        // in live view or busy (a button disabled) are left alone; errors stay quiet.
        // A tick a second counts down to the next check, shown above the card size control.
        startRefresh : {
            value: function()
            {
                clearInterval(self.refreshTimer);
                self.nextRefresh = Date.now() + 60000;
                self.refreshTimer = setInterval(self.tickRefresh, 1000);
                self.showCountdown();
                if(!self.refreshOnShow)
                {
                    self.refreshOnShow = true;
                    document.addEventListener("visibilitychange", function() { if(!document.hidden) self.refresh(); });
                }
            },
            enumerable: false
        },
        tickRefresh : {
            value: function()
            {
                if(Date.now() >= self.nextRefresh) self.refresh();
                else self.showCountdown();
            },
            enumerable: false
        },
        showCountdown : {
            value: function()
            {
                var seconds = Math.max(0, Math.ceil((self.nextRefresh - Date.now()) / 1000));
                $("#refresh-countdown").text("Next check in " + seconds + "s");
            },
            enumerable: false
        },
        refresh : {
            value: function()
            {
                if(!$("#networkContainer .cameraContainer").length)  // another page is shown
                {
                    clearInterval(self.refreshTimer);
                    self.refreshTimer = null;
                    return;
                }
                if(document.hidden) return;  // the countdown waits at 0 until the tab is back
                self.nextRefresh = Date.now() + 60000;
                self.showCountdown();
                var busy = function(card)
                {
                    return !card.closest("body").length || card.find(".live-view-button").hasClass("live") ||
                           card.find(".mdl-button[disabled]").length > 0;
                };
                $.when(homescreenData, cameraInfo).done(function(home, info)
                {
                    // The lock and motion toggles keep these current; unknown (undefined) counts as on.
                    var disarmed = {};
                    $.each(home.networks || [], function(i, n) { if(n.armed === false) disarmed[n.id] = true; });
                    $("#networkContainer .camera").each(function()
                    {
                        var card = $(this), old = card.data("camera");
                        if(!old || busy(card) || card.css("display") == "none" || disarmed[old.network_id] ||
                           (info[old.camera_id] || {}).enabled === false) return;
                        // A red dot while Blink is asked, lit at least a second so it can be seen.
                        card.addClass("checking");
                        var lit = Date.now();
                        var unlight = function() { setTimeout(function() { card.removeClass("checking"); }, Math.max(0, 1000 - (Date.now() - lit))); };
                        self.presenter.getCamera(old.network_id, old.camera_id, old.name, function(data)
                        {
                            unlight();
                            if(busy(card)) return;  // changed while asking
                            card.data("camera", data);
                            self.updateContent(card, data);
                            if(data.thumbnail != card.data("thumbnail")) self.getThumbnail(card, data, function() {});
                        }, unlight);
                    });
                });
            },
            enumerable: false
        },
        requestThumbnail : {
            value: function(data)
            {
                var card = $("#card" + data.camera_id);
                
                var image = card.find(".mdl-card__title");
                image.css("background-image", "none");
                
                image.find(".mdl-spinner").show();
                
                card.find(".description").html("");
                card.find(".icons").html("");
                card.find(".mdl-button").attr("disabled", true);
                
                self.presenter.requestThumbnail(data.network_id, data.camera_id);
            },
            enumerable: false
        },
        onRequestThumbnail : {
            value: function(data)
            {
                setTimeout(function()
                {
                    self.presenter.checkCommand(data.network_id, data.id, self.onThumbnailCommand);
                }, 2000);
            },
            enumerable: false
        },
        onThumbnailCommand : {
            value: function(data)
            {
                if(data.complete)
                {
                    self.presenter.getCamera(data.commands[0].network_id, data.commands[0].camera_id, "", function(data)
                    {
                        self.showSnapshot($("#card" + data.camera_id), data);
                    });
                }
                else
                {
                    setTimeout(function()
                    {
                        self.presenter.checkCommand(data.commands[0].network_id, data.commands[0].id, self.onThumbnailCommand);
                    }, 2000);
                }
            },
            enumerable: false
        },
        // The new snapshot. Blink can say it's done before the image is: while it still sends
        // the picture shown before, ask again (past the browser's cache) every 2s, up to 20s.
        // The buttons stay disabled until then, which also keeps the auto-refresh off the card.
        showSnapshot : {
            value: function(card, data)
            {
                var before = card.data("image"), tries = 10;
                var attempt = function(fresh)
                {
                    self.getThumbnail(card, data, function(error)
                    {
                        self.updateContent(card, data);
                        card.find(".mdl-card__title .mdl-spinner").hide();
                        self.showError(error);
                    }, fresh, function(image)
                    {
                        if(image == before && --tries > 0)
                        {
                            setTimeout(function() { attempt(true); }, 2000);
                            return false;
                        }
                        self.updateContent(card, data);
                        if(image == before) self.showError({message: "Blink hasn't sent the new snapshot yet; try again shortly"});
                        return true;
                    });
                };
                attempt(false);
            },
            enumerable: false
        },
        clickLiveView : {
            value: function(data)
            {
                var card = $("#card" + data.camera_id);
                
                var button = card.find(".live-view-button");
                
                if(!button.prop('disabled'))
                {
                    if(!button.hasClass("live"))
                    {
                        self.presenter.requestLiveView(data.network_id, data.camera_id);
                    }
                    else
                    {
                        button.attr("disabled", true);
                        self.presenter.requestUnjoin(data.camera_id);
                    }
                }
            },
            enumerable: false
        },
        clickMoreInfo : {
            value: function(data)
            {
                var card = $("#card" + data.camera_id);
                
                var button = card.find(".more-info-button");
                
                if(!button.prop('disabled'))
                {
                    var advanced = card.find(".advanced");
                    
                    if(!button.hasClass("live"))
                    {
                        button.addClass("live");
                        advanced.show();
                    }
                    else
                    {
                        button.removeClass("live");
                        advanced.hide();
                    }
                }
            },
            enumerable: false
        },
        clickRecord : {
            value: function(data)
            {
                var card = $("#card" + data.camera_id);
                var recording = card.data("recording");
                if(recording) recording.stop();
                else self.startRecording(card, data);
            },
            enumerable: false
        },
        // Record the live view in the browser, then share the clip (the share sheet, where the
        // browser has one for files) or download it as "<camera> <date time>.mp4". MP4 where
        // the browser can make it (Safari, Chrome 126+), else WebM (Firefox). Chrome and Edge
        // record the video element itself, sound included; the others record a canvas copy of
        // the picture, without sound. Stopped after MAX_RECORDING_MS, or with live view.
        startRecording : {
            value: function(card, data)
            {
                var MAX_RECORDING_MS = 5 * 60 * 1000;
                var video = card.find("video")[0];
                var button = card.find(".record-button");
                var type = ["video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"]
                    .filter(function(t) { return MediaRecorder.isTypeSupported(t); })[0];
                var capture, recorder;
                try
                {
                    capture = self.captureVideo(video);
                    recorder = new MediaRecorder(capture.stream, type ? {mimeType: type} : {});
                }
                catch(e)
                {
                    if(capture) capture.stop();
                    self.showError({message: "Can't record live view: " + e.message});
                    return;
                }

                var chunks = [];
                var started = new Date();
                var recording = {
                    stop: function() { if(recorder.state != "inactive") recorder.stop(); }
                };
                var limit = setTimeout(recording.stop, MAX_RECORDING_MS);
                recorder.ondataavailable = function(e) { if(e.data.size) chunks.push(e.data); };
                recorder.onstop = function()
                {
                    clearTimeout(limit);
                    capture.stop();
                    card.removeData("recording");
                    button.removeClass("live").attr("title", "Record live view");
                    button.find(".action").removeClass("fa-stop").addClass("fa-circle");

                    if(!chunks.length) { self.showError({message: "Nothing was recorded"}); return; }
                    var mime = (recorder.mimeType || type || "video/webm").split(";")[0];
                    var name = (data.name || "Blink") + " " + moment(started).format("YYYY-MM-DD HH.mm.ss");
                    self.saveRecording(new Blob(chunks, {type: mime}),
                        name.replace(/[\\/:*?"<>|]+/g, "_") + (/mp4/.test(mime) ? ".mp4" : ".webm"));
                };
                recorder.onerror = function(e)
                {
                    self.showError({message: "Recording failed: " + ((e.error && e.error.message) || "unknown error")});
                    recording.stop();
                };

                recorder.start(1000);  // a chunk a second, so stopping has little left to wait for
                card.data("recording", recording);
                button.addClass("live").attr("title", "Stop recording");
                button.find(".action").removeClass("fa-circle").addClass("fa-stop");
            },
            enumerable: false
        },
        // A MediaStream of the video: {stream, stop}.
        captureVideo : {
            value: function(video)
            {
                if(video.captureStream)
                {
                    var own = video.captureStream();
                    return {stream: own, stop: function() {}};  // its tracks end with the element's source
                }

                // Safari and Firefox (whose mozCaptureStream mutes the page): copy frames to a canvas.
                if(!video.videoWidth) throw new Error("the video hasn't started");
                var canvas = document.createElement("canvas");
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                var context = canvas.getContext("2d");
                var running = true;
                (function draw()
                {
                    if(!running) return;
                    context.drawImage(video, 0, 0, canvas.width, canvas.height);
                    requestAnimationFrame(draw);  // pauses while the tab is hidden, and so does the copy
                })();
                var stream = canvas.captureStream(30);
                return {stream: stream, stop: function()
                {
                    running = false;
                    stream.getTracks().forEach(function(track) { track.stop(); });
                }};
            },
            enumerable: false
        },
        saveRecording : {
            value: function(blob, name)
            {
                var download = function()
                {
                    var url = URL.createObjectURL(blob);
                    var a = $("<a/>", {href: url, download: name}).appendTo("body");
                    a[0].click();
                    a.remove();
                    setTimeout(function() { URL.revokeObjectURL(url); }, 60000);
                };

                var file = new File([blob], name, {type: blob.type});
                if(navigator.canShare && navigator.canShare({files: [file]}))
                {
                    navigator.share({files: [file], title: name}).catch(function(e)
                    {
                        if(e.name != "AbortError") download();  // not cancelled: share wasn't allowed, say
                    });
                }
                else download();
            },
            enumerable: false
        },
        onRequestLiveView : {
            value: function(data, camera_id)
            {
                var card = $("#card" + camera_id);
                card.find(".live-view-button").attr("disabled", true);
                
                self.presenter.requestJoin(camera_id, data, self.onJoin);
            },
            enumerable: false
        },
        onUnjoin : {
            value: function(data, camera_id)
            {
                var card = $("#card" + camera_id);
                card.find(".live-view-button").attr("disabled", true);
                
                var video = card.find("video");
                
                var button = card.find(".live-view-button");
                
                button.attr("disabled", false);
                button.removeClass("live").attr("title", "Start live view");
                button.find(".action").removeClass("fa-eye-slash").addClass("fa-eye");

                // a recording in progress is saved with what it has
                var recording = card.data("recording");
                if(recording) recording.stop();
                card.find(".record-button").hide();

                video.hide();
                
                video[0].pause();
            },
            enumerable: false
        },
        onJoin : {
            value: function(data)
            {
                if(Hls.isSupported())
                {
                    var card = $("#card" + data.camera_id);
                    
                    var video = card.find("video");
                    
                    var button = card.find(".live-view-button");
                    
                    button.attr("disabled", false);
                    button.addClass("live").attr("title", "Stop live view");
                    button.find(".action").removeClass("fa-eye").addClass("fa-eye-slash");
                    
                    video.show();
                    
                    var hlsConfig = {
                        manifestLoadingTimeOut: 100000
                    };
                    
                    var hls = new Hls(hlsConfig);
                    hls.loadSource(data.url);
                    hls.attachMedia(video[0]);
                    hls.on(Hls.Events.MANIFEST_PARSED,function()
                    {
                      video[0].play();
                      if(window.MediaRecorder) card.find(".record-button").show();
                    });
                    hls.on(Hls.Events.ERROR, function (event, data)
                    {
                        console.warn('Error event:', data);
                        
                        switch (data.details)
                        {
                            case Hls.ErrorDetails.MANIFEST_LOAD_ERROR:
                                console.warn("Cannot load " + data.url + '. Code ' + data.response.code + ' . Text: ' + data.response.text);
                                break;
                            case Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT:
                                console.warn('Timeout while loading manifest');
                                break;
                            case Hls.ErrorDetails.MANIFEST_PARSING_ERROR:
                                console.warn('Error while parsing manifest:' + data.reason);
                                break;
                            case Hls.ErrorDetails.LEVEL_LOAD_ERROR:
                                console.warn('Error while loading level playlist');
                                break;
                            case Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT:
                                console.warn('Timeout while loading level playlist');
                                break;
                            case Hls.ErrorDetails.LEVEL_SWITCH_ERROR:
                                console.warn('Error while trying to switch to level ' + data.level);
                                break;
                            case Hls.ErrorDetails.FRAG_LOAD_ERROR:
                                console.warn('Error while loading fragment ' + data.frag.url);
                                break;
                            case Hls.ErrorDetails.FRAG_LOAD_TIMEOUT:
                                console.warn('Timeout while loading fragment ' + data.frag.url);
                                break;
                            case Hls.ErrorDetails.FRAG_LOOP_LOADING_ERROR:
                                console.warn('Fragment-loop loading error');
                                break;
                            case Hls.ErrorDetails.FRAG_DECRYPT_ERROR:
                                console.warn('Decrypting error:' + data.reason);
                                break;
                            case Hls.ErrorDetails.FRAG_PARSING_ERROR:
                                console.warn('Parsing error:' + data.reason);
                                break;
                            case Hls.ErrorDetails.KEY_LOAD_ERROR:
                                console.warn('Error while loading key ' + data.frag.decryptdata.uri);
                                break;
                            case Hls.ErrorDetails.KEY_LOAD_TIMEOUT:
                                console.warn('Timeout while loading key ' + data.frag.decryptdata.uri);
                                break;
                            case Hls.ErrorDetails.BUFFER_APPEND_ERROR:
                                console.warn('Buffer append error');
                                break;
                            case Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR:
                                console.warn('Buffer add codec error for ' + data.mimeType + ':' + data.err.message);
                                break;
                            case Hls.ErrorDetails.BUFFER_APPENDING_ERROR:
                                console.warn('Buffer appending error');
                                break;
                            case Hls.ErrorDetails.BUFFER_STALLED_ERROR:
                                console.warn('Buffer stalled error');
                                break;
                            default:
                                break;
                        }
                        
                        if (data.fatal)
                        {
                            console.error('Fatal error :' + data.details);
                            
                            switch (data.type)
                            {
                                case Hls.ErrorTypes.MEDIA_ERROR:
                                    
                                    break;
                                case Hls.ErrorTypes.NETWORK_ERROR:
                                    console.error('A network error occured');
                                    break;
                                default:
                                    console.error('An unrecoverable error occured');
                                    hls.destroy();
                                    break;
                            }
                        }
                    });
                    
                    hls.on(Hls.Events.BUFFER_CREATED, function (event, data)
                    {
                        
                    });
                    hls.on(Hls.Events.BUFFER_APPENDING, function (event, data)
                    {
                        
                    });
                    hls.on(Hls.Events.FPS_DROP, function (event, data)
                    {
                        
                    });
                }
            },
            enumerable: false
        },
        showError : {
            value: function(data)
            {
                document.querySelector('#toast').MaterialSnackbar.showSnackbar({message: data.message});
            },
            enumerable: false
        }
    });

    views.CameraView = CameraView;
})(blink.views);