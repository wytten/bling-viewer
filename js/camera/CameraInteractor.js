(function(interactors)
{
    // camera id -> the proxy's id for its live view, which it takes to stop it
    var liveStreams = {};

    function CameraInteractor()
    {
        
    }

    Object.defineProperties(CameraInteractor.prototype,
    {
        getCamera : {
            value: function(networkId, cameraId, listener)
            {
				$.ajax
				({
					type: "GET",
					url: "https://rest-" + credentials.region + "." + server + "/network/" + networkId + "/camera/" + cameraId,
                    dataType: 'json',
					beforeSend: function(xhr) {                        
						xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
					},
					success: function (data)
					{
						listener.onSuccess(data);
					},
					error: function (jqxhr, textStatus, error)
					{
						listener.onError(jqxhr.responseJSON);
					}
				});
            },
            enumerable: false
        },
        // Blink's "thumbnail" field comes in three shapes (same handling as blinkpy):
        //   "/api/v3/media/...thumbnail.jpg?ts=...&ext="  current full path (some without "&ext="), use as is
        //   "1700000000"                                   just a timestamp, build the v3 path
        //   "/media/production/.../thumbnail"              legacy, append ".jpg"
        thumbnailPath : {
            value: function(camera, info)
            {
				var thumb = String(camera.thumbnail || "");
				if(/^\d+$/.test(thumb))
				{
					return "/api/v3/media/accounts/" + credentials.account.id + "/networks/" + camera.network_id +
						"/" + (camera.type || (info[camera.camera_id] || {}).type || "catalina") + "/" + camera.camera_id + "/thumbnail/thumbnail.jpg?ts=" + thumb + "&ext=";
				}
				if(/&ext=$/.test(thumb) || /\?ts=/.test(thumb) || /\.jpg(\?|$)/.test(thumb))
				{
					return thumb;
				}
				return thumb + ".jpg";
            },
            enumerable: false
        },
        // fresh: past the browser's cache, for an image Blink has replaced under the same URL.
        getThumbnail : {
            value: function(camera, listener, fresh)
            {
				var self = this;
				// A bare-timestamp thumbnail needs the camera's product type, which only the homescreen has.
				cameraInfo.done(function(info)
				{
					var path = self.thumbnailPath(camera, info);
					var url = /^https?:/.test(path) ? path : "https://rest-" + credentials.region + "." + server + path;
					$.ajax
					({
						type: "GET",
						url: url,
						mimeType: "text/plain; charset=x-user-defined",
						beforeSend: function(xhr) {
							xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
							if(fresh) xhr.setRequestHeader("Cache-Control", "no-cache");
						},
						success: function (data)
						{
							listener.onSuccess(base64Encode(data));
						},
						error: function (jqxhr, textStatus, error)
						{
							listener.onError(jqxhr.responseJSON);
						}
					});
				});
            },
            enumerable: false
        },
        requestThumbnail : {
            value: function(network, camera, listener)
            {
				$.ajax
				({
					type: "POST",
					url: "https://rest-" + credentials.region + "." + server + "/network/" + network + "/camera/" + camera + "/thumbnail",
                    dataType: 'json',
					beforeSend: function(xhr) {                        
						xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
					},
					success: function (data)
					{
						listener.onSuccess(data);
					},
					error: function (jqxhr, textStatus, error)
					{
						listener.onError(jqxhr.responseJSON);
					}
				});
            },
            enumerable: false
        },
        requestLiveView : {
            value: function(network, camera, listener)
            {
				cameraInfo.done(function(info)
				{
					var type = (info[camera] || {}).type;
					var base = "https://rest-" + credentials.region + "." + server;
					var path = /^(owl|hawk)$/.test(type) ? "/api/v2/accounts/" + credentials.account.id + "/networks/" + network + "/owls/" + camera + "/liveview"
						: type == "lotus" ? "/api/v2/accounts/" + credentials.account.id + "/networks/" + network + "/doorbells/" + camera + "/liveview"
						: "/api/v6/accounts/" + credentials.account.id + "/networks/" + network + "/cameras/" + camera + "/liveview";
					$.ajax
					({
						type: "POST",
						url: base + path,
						data: JSON.stringify({intent: "liveview", motion_event_start_time: null}),
						contentType: 'application/json',
						dataType: 'json',
						beforeSend: function(xhr) {
							xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
						},
						success: function (data)
						{
							data.network_id = network;
							listener.onSuccess(data);
						},
						error: function (jqxhr, textStatus, error)
						{
							listener.onError(jqxhr.responseJSON || {message: "Live view request failed (" + jqxhr.status + ")"});
						}
					});
				});
            },
            enumerable: false
        },
        checkCommand : {
            value: function(network, command, listener)
            {
				$.ajax
				({
					type: "GET",
					url: "https://rest-" + credentials.region + "." + server + "/network/" + network + "/command/" + command,
                    dataType: 'json',
					beforeSend: function(xhr) {                        
						xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
					},
					success: function (data)
					{
						listener.onSuccess(data);
					},
					error: function (jqxhr, textStatus, error)
					{
						listener.onError(jqxhr.responseJSON);
					}
				});
            },
            enumerable: false
        },
        joinCommand : {
            value: function(network, camera, command, listener)
            {
				$.ajax
				({
					type: "GET",
					url: "https://rest-" + credentials.region + "." + server + "/api/v5/accounts/" + credentials.account.id + "/networks/" + network + "/cameras/" + camera + "/join/" + command,
                    dataType: 'json',
					beforeSend: function(xhr) {                        
						xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
					},
					success: function (data)
					{
						listener.onSuccess(data);
					},
					error: function (jqxhr, textStatus, error)
					{
						listener.onError(jqxhr.responseJSON);
					}
				});
            },
            enumerable: false
        },
        updateCommand : {
            value: function(network, command, listener)
            {
				$.ajax
				({
					type: "POST",
					url: "https://rest-" + credentials.region + "." + server + "/network/" + network + "/update",
                    dataType: 'json',
					beforeSend: function(xhr) {                        
						xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
					},
					success: function (data)
					{
						listener.onSuccess(data);
					},
					error: function (jqxhr, textStatus, error)
					{
						listener.onError(jqxhr.responseJSON);
					}
				});
            },
            enumerable: false
        },
        // A POST that makes the Sync Module do something, then waits for it (the same calls as blinkpy).
        // body: JSON, or none. Done when the command completes, or at once if Blink sent no command.
        command : {
            value: function(network, path, body, listener)
            {
				var self = this;
				$.ajax
				({
					type: "POST",
					url: "https://rest-" + credentials.region + "." + server + path,
					data: body === undefined ? undefined : JSON.stringify(body),
					contentType: body === undefined ? undefined : "application/json",
					dataType: 'json',
					beforeSend: function(xhr) {
						xhr.setRequestHeader("Authorization", "Bearer " + credentials.token);
					},
					success: function (data)
					{
						if(data && data.id) self.waitCommand(network, data.id, listener, 30);
						else listener.onSuccess(data);
					},
					error: function (jqxhr, textStatus, error)
					{
						listener.onError(jqxhr.responseJSON || {message: "Blink refused the change (" + jqxhr.status + ")"});
					}
				});
            },
            enumerable: false
        },
        waitCommand : {
            value: function(network, command, listener, tries)
            {
				var self = this;
				this.checkCommand(network, command, new blink.listeners.BaseDecisionListener(
					function(status)
					{
						if(status.status_code && status.status_code != 908) listener.onError({message: "Sync Module command failed (" + status.status_code + ")"});
						else if(status.complete) listener.onSuccess(status);
						else if(tries <= 0) listener.onError({message: "Sync Module didn't respond in time"});
						else setTimeout(function() { self.waitCommand(network, command, listener, tries - 1); }, 1000);
					},
					function(data)
					{
						listener.onError(data || {message: "Checking the Sync Module failed"});
					}));
            },
            enumerable: false
        },
        // Arm or disarm a location (a Blink "network").
        setArmed : {
            value: function(network, armed, listener)
            {
				this.command(network, "/api/v1/accounts/" + credentials.account.id + "/networks/" + network + "/state/" + (armed ? "arm" : "disarm"), undefined, listener);
            },
            enumerable: false
        },
        // Turn a camera's motion detection on or off; minis and doorbells have their own calls.
        setMotion : {
            value: function(network, camera, enabled, listener)
            {
				var self = this;
				cameraInfo.done(function(info)
				{
					var type = (info[camera] || {}).type;
					var base = "/api/v1/accounts/" + credentials.account.id + "/networks/" + network;
					if(/^(owl|hawk)$/.test(type)) self.command(network, base + "/owls/" + camera + "/config", {enabled: enabled}, listener);
					else if(type == "lotus") self.command(network, base + "/doorbells/" + camera + "/" + (enabled ? "enable" : "disable"), undefined, listener);
					// Other cameras have no accounts/ route: Blink answers that with a 404.
					else self.command(network, "/network/" + network + "/camera/" + camera + "/" + (enabled ? "enable" : "disable"), undefined, listener);
				});
            },
            enumerable: false
        },
        // bling-proxy.py turns Blink's immis stream into HLS (this used to be Bling Desktop on :9192).
        requestJoin : {
            value: function(camera, live, listener)
            {
				cameraInfo.done(function(info)
				{
					$.ajax
					({
						type: "POST",
						url: "live/start",
						data: JSON.stringify({
							camera_id: camera, network_id: live.network_id, serial: (info[camera] || {}).serial,
							server: live.server, command_id: live.command_id, polling_interval: live.polling_interval,
							liveview_token: live.liveview_token || live.liveViewToken,
							token: credentials.token, region: credentials.region
						}),
						dataType: 'json',
						contentType: 'application/json',
						success: function (data)
						{
							liveStreams[camera] = data.stream;
							listener.onSuccess(data);
						},
						error: function (jqxhr, textStatus, error)
						{
							listener.onError(jqxhr.responseJSON || {message: "Live view failed (" + jqxhr.status + "); restart bling-proxy.py"});
						}
					});
				});
            },
            enumerable: false
        },
        requestUnjoin : {
            value: function(camera, listener)
            {
				$.ajax
				({
					type: "POST",
					url: "live/stop",
					data: JSON.stringify({stream: liveStreams[camera]}),
					dataType: 'json',
					contentType: 'application/json',
					success: function (data)
					{
						listener.onSuccess(data);
					},
					error: function (jqxhr, textStatus, error)
					{
						listener.onError(jqxhr.responseJSON || {message: "Stopping live view failed (" + jqxhr.status + ")"});
					}
				});
            },
            enumerable: false
        }
    });

    interactors.CameraInteractor = CameraInteractor;
})(blink.interactors);
