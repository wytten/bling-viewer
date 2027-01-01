(function(views)
{
    var self;
    var timeline;
    var KINDS = ["Human", "Deer", "Squirrel", "Other"];  // what a clip can show (the proxy's /labels)

    function ActivityView(presenter)
    {
        self = this;
        this.presenter = presenter;
    }

    Object.defineProperties(ActivityView.prototype,
    {
        init : {
            value: function()
            {

            },
            enumerable: false
        },
        onLogin : {
            value: function()
            {
                var activity = $("<a/>", {class: "link", href: "#", title: "Activity", html: "<i class='fas fa-running'></i>"});
                
                activity.click(function(evt)
                {
                    $(this).addClass("selected").siblings().removeClass("selected");
                    
                    self.presenter.getCameras();
                    evt.preventDefault();
                });
                
                activity.appendTo($(".drawer .navigation"));
            },
            enumerable: false
        },
        onCameras : {
            value: function(data, networks)
            {
                this.initTable(data, networks || []);
            },
            enumerable: false
        },
        initTable : {
            value: function(cameras, networks)
            {
                $(".content").html("<div class='activityPage'><ul class='tabs'></ul><div class='activityBody'>" +
                                    "<div class='clipColumn'><div class='clipTools'>" +
                                    "<label title='Show and select every clip'><input type='checkbox' class='selectAll'/>All</label>" +
                                    "<button class='deleteClips' type='button' disabled title='Delete the selected clips'>" +
                                    "<i class='fas fa-trash-alt'></i> <span>Delete</span></button></div>" +
                                    "<div class='clipKinds'>" + $.map(KINDS, function(kind)
                                    {
                                        return "<label title='Show only " + kind + " clips, all selected'><input type='checkbox' class='selectKind' value='" + kind + "'/>" + kind + "</label>";
                                    }).join("") + "</div>" +
                                    "<div class='tableContainer'><ul class='activity display' width='100%'></ul></div></div>" +
                                    "<div class='videoContainer'></div></div></div>");
                
                this.cameras = cameras;
                this.clipCount = 0;
                this.network = null;  // the location (network_id) shown; null: all
                var sources = 2;  // cloud page 1 and Sync Module local storage
                self.nextKey = null;  // the next page of cloud clips (Blink's pagination_key)
                self.emptyPages = 0;  // cloud pages in a row with no clips
                var cloudMore = true;
                var loading = false;

                // In the (white) video area: the clip column has a black background.
                $(".videoContainer").html("<p class='empty'>Loading clips…</p>");

                // The locations, as on the cameras page: All, then one tab per network, by name (address).
                var tabs = $(".activityPage .tabs");
                var tab = function(label, network)
                {
                    $("<li/>", {text: label, class: network === null ? "active" : "", "data-network": network === null ? "" : network}).click(function()
                    {
                        $(this).addClass("active").siblings().removeClass("active");
                        self.network = network;
                        selectedNetwork = network;
                        self.refilter();
                    }).appendTo(tabs);
                };
                tab("All", null);
                $.each(networks.slice().sort(function(a, b) { return compareNames(a.name, b.name); }),
                       function(i, n) { tab(n.name, n.network_id); });

                var more = function()
                {
                    if(!cloudMore || loading) return;
                    loading = true;
                    self.loadVideos(self.nextKey, function(m) { cloudMore = m; loading = false; settle(); });
                };

                // Once both sources have answered: keep a clip of the shown location selected,
                // and fetch more cloud clips while the list doesn't fill its column.
                var settle = function()
                {
                    if(sources > 0) return;
                    var shown = $("ul.activity li").not(".filtered");
                    var box = $(".tableContainer")[0];
                    if(box && box.scrollHeight <= box.clientHeight + 1) more();
                    if(!shown.length)
                    {
                        $("ul.activity li.selected").removeClass("selected");
                        var name = tabs.find("li.active").text();
                        var kinds = self.kinds();
                        $(".videoContainer").html($("<p class='empty'/>").text(
                            loading ? "Loading clips…" :
                            self.clipCount == 0 ? "No clips found in Blink's cloud storage or on a Sync Module." :
                            "No " + (kinds.length ? kinds.join(" or ") + " " : "") + "clips for " + name + "."));
                    }
                    else if(!shown.filter(".selected").length)
                    {
                        shown.first().trigger("click");
                    }
                };

                self.settle = settle;

                // The location chosen last, here or on the cameras page (if it still exists).
                tabs.children().filter(function() { return selectedNetwork !== null && +$(this).attr("data-network") === +selectedNetwork; }).click();

                var sourceDone = function()
                {
                    --sources;
                    settle();
                };

                // All means every clip: it unticks the kinds, to show them all again.
                $(".clipTools .selectAll").change(function()
                {
                    var on = this.checked;  // refilter redraws the box
                    if(on && self.kinds().length)
                    {
                        $(".clipKinds .selectKind").prop("checked", false);
                        self.refilter();
                    }
                    $("ul.activity li").not(".filtered").find(".pick").prop("checked", on);
                    self.updateTools();
                });
                $(".clipKinds .selectKind").change(function()
                {
                    self.refilter();
                    if(this.checked) self.ofKind(this.value).find(".pick").prop("checked", true);
                    self.updateTools();
                });
                $(".clipTools .deleteClips").click(function() { self.deletePicked(); });

                self.loadVideos(null, function(m) { cloudMore = m; sourceDone(); });

                self.presenter.getLocalClips(function(clips)
                {
                    $.each(clips, function(i, clip) { self.addClip(clip); });
                }, sourceDone);
                
                $(".tableContainer").scroll(function()
                {
                    if(Math.round($(this)[0].scrollHeight - $(this).scrollTop()) === Math.round($(this).outerHeight()))
                    {
                        more();
                    }
                });
            },
            enumerable: false
        },
        // The selected clips shown, and the Select all / Delete controls to match.
        picked : {
            value: function()
            {
                return $("ul.activity li").not(".filtered").filter(function() { return $(this).find(".pick").prop("checked"); });
            },
            enumerable: false
        },
        // The clips of the location shown that are labelled as this kind, ticked or not.
        ofKind : {
            value: function(kind)
            {
                return $("ul.activity li").filter(function()
                {
                    var shows = $(this).data("clip").shows;
                    return shows && shows.label == kind && self.inLocation(this);
                });
            },
            enumerable: false
        },
        // The kinds ticked under All: only clips of those are shown (none ticked: every clip).
        kinds : {
            value: function()
            {
                return $(".clipKinds .selectKind:checked").map(function() { return this.value; }).get();
            },
            enumerable: false
        },
        // Hide the clips the location and kinds leave out, and unpick them: only delete what's shown.
        refilter : {
            value: function()
            {
                $("ul.activity li").each(function() { $(this).toggleClass("filtered", !self.shows(this)); });
                $("ul.activity li.filtered .pick").prop("checked", false);
                self.updateTools();
                if(self.settle) self.settle();
            },
            enumerable: false
        },
        // A select-all checkbox to match its clips: ticked if all are picked, a dash if some are.
        matchBox : {
            value: function(box, n, of)
            {
                box.prop("checked", n > 0 && n == of).prop("indeterminate", n > 0 && n < of);
            },
            enumerable: false
        },
        updateTools : {
            value: function()
            {
                var shown = $("ul.activity li").not(".filtered").length;
                var n = self.picked().length;
                self.matchBox($(".clipTools .selectAll"), self.kinds().length ? 0 : n, shown);  // a kind ticked says what's picked
                $(".clipKinds .selectKind").each(function()
                {
                    var none = !this.checked && !self.ofKind(this.value).length;
                    $(this).prop("disabled", none).parent().toggleClass("none", none);
                });
                var button = $(".clipTools .deleteClips");
                if(button.hasClass("busy")) return;
                button.prop("disabled", n == 0).find("span").text(n ? "Delete (" + n + ")" : "Delete");
            },
            enumerable: false
        },
        deletePicked : {
            value: function()
            {
                var lis = self.picked();
                if(!lis.length) return;
                var where = lis.filter(function() { return $(this).data("clip").local; }).length ? " Clips on a Sync Module are deleted from it too." : "";
                if(!window.confirm("Delete " + lis.length + " clip" + (lis.length == 1 ? "" : "s") + "? This can't be undone." + where)) return;

                var button = $(".clipTools .deleteClips").addClass("busy").prop("disabled", true);
                button.find("span").text("Deleting…");
                var clips = lis.map(function() { return $(this).data("clip"); }).get();
                self.presenter.deleteClips(clips, function(clip)
                {
                    lis.filter(function() { return $(this).data("clip") === clip; }).remove();
                    self.clipCount--;
                },
                function(errors)
                {
                    button.removeClass("busy");
                    self.updateTools();
                    if(errors.length) self.showError({message: "Some clips weren't deleted: " + errors[0].message});
                    if(self.settle) self.settle();
                });
            },
            enumerable: false
        },
        // Whether a clip's <li> belongs to the location shown.
        inLocation : {
            value: function(li)
            {
                return self.network === null || +$(li).attr("data-network") === +self.network;
            },
            enumerable: false
        },
        // Whether a clip's <li> is shown: of the location, and of a kind ticked if any are.
        shows : {
            value: function(li)
            {
                var kinds = self.kinds(), shows = ($(li).data("clip") || {}).shows;
                return self.inLocation(li) && (!kinds.length || !!shows && kinds.indexOf(shows.label) >= 0);
            },
            enumerable: false
        },
        // One page of cloud clips (key: Blink's pagination_key; null: the first); done(moreAvailable).
        loadVideos : {
            value: function(key, done)
            {
                self.presenter.getVideos(key, function(data)
                {
                  homescreenData.done(function(home)
                  {
                    console.log("Activity page " + (key == null ? 1 : key) + ":", data);

                    if(!data.media)
                    {
                        self.showError({message: "Unexpected response for cloud clips (see the browser console)"});
                    }

                    // A clip without its location: the location of the camera with its name.
                    var networkOf = {};
                    $.each([].concat(home.cameras || [], home.owls || [], home.doorbells || []), function(i, c) { networkOf[c.name] = c.network_id; });

                    var media = $.grep(data.media || [], function(v) { return !v.deleted && v.media; });
                    $.each(media, function(key, value)
                    {
                        var name = value.device_name || value.camera_name;  // newer API: device_name
                        self.addClip({
                            created_at: value.created_at,
                            name: name,
                            network_id: value.network_id != null ? value.network_id : networkOf[name],
                            cloudId: value.id,
                            photoCapture: value.source == "snapshot",  // Photo Capture: the day's hourly pictures
                            thumbnail: self.thumbnailPath(value.thumbnail),
                            play: function(onUrl, onError)
                            {
                                self.presenter.getMedia(self.apiPath(value.media), function(content)
                                {
                                    onUrl("data:video/mp4;base64," + content);
                                });
                            }
                        });
                    });

                    // A page can come back with no clips but a key to more (blinkpy keeps going, for
                    // up to 10 empty pages in a row): stop only at no key, the same key, or that many.
                    self.emptyPages = media.length ? 0 : (self.emptyPages || 0) + 1;
                    self.nextKey = data.pagination_key;
                    done(data.pagination_key != null && data.pagination_key !== key && self.emptyPages < 10);
                  });
                },
                function() { done(false); });
            },
            enumerable: false
        },
        // A media URL as a path on the Blink API host (only it gets the token); null if on another host.
        apiPath : {
            value: function(url)
            {
                if(!url) return null;
                url = String(url).replace(/^https:\/\/rest-[^\/]+\.immedia-semi\.com(?=\/)/, "");
                return url.charAt(0) == "/" ? url : null;
            },
            enumerable: false
        },
        // A clip's small thumbnail: the older API gives the path without its "_s.jpg"; v4 gives .../thumbnail/contents.
        thumbnailPath : {
            value: function(url)
            {
                var path = self.apiPath(url);
                if(!path) return null;
                return /\.\w+$|\?|\/contents$/.test(path) ? path : path + "_s.jpg";
            },
            enumerable: false
        },
        // Add a clip to the list, keeping it newest first.
        addClip : {
            value: function(clip)
            {
                self.clipCount++;

                var time = moment(clip.created_at);
                var li = $("<li/>", {"data-time": time.valueOf(), "data-network": clip.network_id, title: (clip.name || "") + " – " + time.format("lll") +
                                     (clip.local ? " (Sync Module local storage)" : "") +
                                     (clip.photoCapture ? " (Photo Capture: the 24 hours to then)" : ""),
                                     html: '<div class="thumbnail"><div class="loadingContainer"><div class="mdl-spinner mdl-spinner--single-color mdl-js-spinner is-active"></div></div></div>'});

                var later = $("ul.activity li").filter(function() { return +$(this).attr("data-time") < time.valueOf(); }).first();
                if(later.length) li.insertBefore(later); else li.appendTo($("ul.activity"));
                li.data("clip", clip);
                li.toggleClass("filtered", !self.shows(li));
                $("<input/>", {type: "checkbox", class: "pick", title: "Select"}).appendTo(li)
                    .prop("checked", self.kinds().length > 0 && !li.hasClass("filtered"))  // a kind ticked: all its clips are
                    .click(function(evt) { evt.stopPropagation(); })  // don't also play it
                    .change(function() { self.updateTools(); });
                self.updateTools();

                var label = $("<div/>", {class: "timeVideo", html: time.fromNow() + (clip.name ? "<br>" + $("<span/>").text(clip.name).html() : "")});
                if(clip.photoCapture) $("<div/>", {class: "kind", text: "Photo Capture"}).appendTo(label);
                if(clip.shows) $("<div/>", {class: "kind", text: clip.shows.label, title: clip.shows.what || ""}).appendTo(label);
                var showThumbnail = function(css)
                {
                    var container = li.find(".thumbnail");
                    container.html("");
                    var thumbnail = $("<div/>", {class: "videoThumbnail" + (clip.local ? " local" : "")});
                    if(css) thumbnail.css("background-image", css);
                    else thumbnail.html("<i class='fas fa-hdd' title='Sync Module local storage'></i>");
                    thumbnail.appendTo(container);
                    label.prependTo(thumbnail);
                };

                if(clip.thumbnail)
                {
                    self.presenter.getMedia(clip.thumbnail, function(content)
                    {
                        showThumbnail("url('data:image/png;base64," + content + "')");
                    });
                }
                else
                {
                    showThumbnail(null);  // local clips have no thumbnail
                }

                li.on('click', function ()
                {
                    $(this).addClass('selected').siblings().removeClass('selected');

                    $(".videoContainer").html("<div class=\"mdl-progress mdl-js-progress mdl-progress__indeterminate\"></div>" +
                        (clip.local ? "<p class='empty'>Fetching clip from the Sync Module…</p>" : ""));
                    componentHandler.upgradeAllRegistered();

                    clip.play(function(src)
                    {
                        if(!li.hasClass("selected")) return;  // another clip was picked meanwhile
                        // The player's own Download (its ⋮ menu) can only save "download.mp4", and a page
                        // can't add to that menu: hide it, and put a download link over the video instead.
                        var video = $("<video controls autoplay controlsList='nodownload'/>").attr("src", src);
                        var link = $("<a class='download' title='Download clip'><i class='fas fa-download'></i></a>")
                            .attr({href: src, download: self.clipFileName(clip)});
                        var clock = clip.photoCapture ? self.showClock(video[0], clip) : $();
                        $(".videoContainer").empty().append(video, link, clock);
                        self.keepOnPicture(video[0], link, clock);
                    },
                    function(error)
                    {
                        $(".videoContainer").html("");
                        self.showError(error);
                    });
                });

                componentHandler.upgradeAllRegistered();
            },
            enumerable: false
        },
        renderThumbnail : {
            value: function(data, type, row, meta)
            {
                self.presenter.getMedia(data, function(content)
                {
                    var container = $("#thumbnail" + meta.row);
                    
                    container.html("");
                    
                    var thumbnail = $("<div/>", {class: "videoThumbnail"});
                    thumbnail.css("background-image", "url('data:image/png;base64," + content + "')");
                    
                    thumbnail.appendTo(container);
                });
                
                return '<div class="thumbnail" id="thumbnail' + meta.row + '"><div class="loadingContainer"><div class="mdl-spinner mdl-spinner--single-color mdl-js-spinner is-active"></div></div></div>';
            },
            enumerable: false
        },
        renderActions : {
            value: function(data, type, row, meta)
            {
                return '<div class="actions"><i class="download fas fa-download" title="Download video" data-path="' + data + '"></i></div>';
            },
            enumerable: false
        },
        // A Photo Capture video is the day's 24 hourly pictures, the last taken at the clip's
        // time; Blink sends no time for each. The clock shows the one on screen.
        showClock : {
            value: function(video, clip)
            {
                var clock = $("<span class='clock'/>");
                $(video).on("loadedmetadata timeupdate seeked", function()
                {
                    if(!video.duration) return;
                    var time = self.pictureTime(clip.created_at, video.currentTime, video.duration);
                    clock.text(time.format("ddd LT")).attr("title", "Taken " + time.format("LLLL"));
                });
                return clock;
            },
            enumerable: false
        },
        // When the picture at second t of a Photo Capture video was taken.
        pictureTime : {
            value: function(createdAt, t, duration)
            {
                var k = Math.min(23, Math.floor(t / duration * 24));
                return moment(createdAt).subtract(23 - k, "hours");
            },
            enumerable: false
        },
        // Keep the download link over the picture's top right corner (and a clock, if any, at
        // its top left, just right of Blink's logo: an eighth of the way across). The video
        // element fills the player; the picture is centred in it, with bars above and below
        // or at the sides.
        keepOnPicture : {
            value: function(video, link, clock)
            {
                var place = function()
                {
                    if(!video.videoWidth || !video.isConnected) return;
                    var w = video.clientWidth, h = video.clientHeight;
                    var scale = Math.min(w / video.videoWidth, h / video.videoHeight);
                    var barX = (w - video.videoWidth * scale) / 2, barY = (h - video.videoHeight * scale) / 2;
                    link.css({top: video.offsetTop + barY + 12,
                              right: link.parent().innerWidth() - video.offsetLeft - w + barX + 16});
                    if(clock) clock.css({top: video.offsetTop + barY + 12, left: video.offsetLeft + barX + video.videoWidth * scale / 8});
                };
                $(video).on("loadedmetadata", place);
                $(window).off("resize.download").on("resize.download", place);  // one handler: this clip's
            },
            enumerable: false
        },
        // A clip's download name: "<camera> <date time>.mp4".
        clipFileName : {
            value: function(clip)
            {
                return ((clip.name || "Blink") + " " + moment(clip.created_at).format("YYYY-MM-DD HH.mm.ss"))
                    .replace(/[\\/:*?"<>|]+/g, "_") + ".mp4";
            },
            enumerable: false
        },
        showError : {
            value: function(data)
            {
                console.error(data);
                document.querySelector('#toast').MaterialSnackbar.showSnackbar({message: (data && data.message) || "Activity request failed"});
            },
            enumerable: false
        }
    });

    views.ActivityView = ActivityView;
})(blink.views);
