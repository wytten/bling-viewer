(function(presenters)
{
    function CameraPresenter(Context)
    {
        this.interactor = Context.getCameraInteractor();
       
        this.cameraView = Context.getCameraView(this);
        this.cameraView.init();
    }

    Object.defineProperties(CameraPresenter.prototype,
    {
        getCamera : {
            // onError: instead of the error toast (the auto-refresh stays quiet).
            value: function(networkId, cameraId, cameraName, onSuccess, onError)
            {
                var self = this;
                    
                this.interactor.getCamera(networkId, cameraId, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        data.camera_status.name = cameraName;
                        onSuccess(data.camera_status);
                    },
                    function(data)
                    {
                        if(onError) onError(data); else self.cameraView.showError(data);
                    }));
            },
            enumerable: false
        },
        getThumbnail : {
            value: function(camera, onSuccess, onError, fresh)
            {
                var self = this;
                    
                this.interactor.getThumbnail(camera, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        onSuccess(data);
                    },
                    function(data)
                    {
                        if(onError) onError(data); else self.cameraView.showError(data);
                    }), fresh);
            },
            enumerable: false
        },
        requestThumbnail : {
            value: function(network, camera)
            {
                var self = this;
                    
                this.interactor.requestThumbnail(network, camera, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        self.cameraView.onRequestThumbnail(data);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                    }));
            },
            enumerable: false
        },
        requestLiveView : {
            value: function(network, camera)
            {
                var self = this;
                    
                this.interactor.requestLiveView(network, camera, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        self.cameraView.onRequestLiveView(data, camera);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                    }));
            },
            enumerable: false
        },
        checkCommand : {
            value: function(network, command, onSuccess)
            {
                var self = this;
                    
                this.interactor.checkCommand(network, command, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        onSuccess(data);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                    }));
            },
            enumerable: false
        },
        joinCommand : {
            value: function(network, camera, command, onSuccess)
            {
                var self = this;
                    
                this.interactor.joinCommand(network, camera, command, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        onSuccess(data);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                    }));
            },
            enumerable: false
        },
        updateCommand : {
            value: function(network, command, onSuccess)
            {
                var self = this;
                    
                this.interactor.updateCommand(network, command, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        onSuccess(data);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                    }));
            },
            enumerable: false
        },
        requestJoin : {
            value: function(camera, live, onSuccess)
            {
                var self = this;
                    
                this.interactor.requestJoin(camera, live, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        onSuccess(data);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                        self.cameraView.onUnjoin(data, camera);  // re-enable the live view button
                    }));
            },
            enumerable: false
        },
        // onDone(ok): ok false after an error (already shown).
        setArmed : {
            value: function(network, armed, onDone)
            {
                var self = this;

                this.interactor.setArmed(network, armed, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        onDone(true);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                        onDone(false);
                    }));
            },
            enumerable: false
        },
        setMotion : {
            value: function(network, camera, enabled, onDone)
            {
                var self = this;

                this.interactor.setMotion(network, camera, enabled, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        onDone(true);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                        onDone(false);
                    }));
            },
            enumerable: false
        },
        requestUnjoin : {
            value: function(camera)
            {
                var self = this;
                    
                this.interactor.requestUnjoin(camera, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        self.cameraView.onUnjoin(data, camera);
                    },
                    function(data)
                    {
                        self.cameraView.showError(data);
                    }));
            },
            enumerable: false
        },
    });

    presenters.CameraPresenter = CameraPresenter;
})(blink.presenters);