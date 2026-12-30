(function(presenters)
{
    function LoginPresenter(Context)
    {
        this.interactor = Context.getLoginInteractor();
       
        this.loginView = Context.getLoginView(this);
        this.loginView.init();

        this.homescreenView = Context.getHomescreenPresenter().view;
        this.networkView = Context.getNetworkPresenter().networkView;
        this.activityView = Context.getActivityPresenter().activityView;
    }

    Object.defineProperties(LoginPresenter.prototype,
    {
        login : {
            value: function(user, password)
            {
                var self = this;
                var stored = this.interactor.getToken();

                this.interactor.login(user, password, stored && stored.hardware_id, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
						if(data["2fa_required"])
						{
							self.pendingSession = data.session;
							self.pendingUser = user;
							self.loginView.onVerificationRequired({user: user});
						}
						else
						{
							self.onTokens(data, user);
							self.getUser();
						}
                    },
                    function(data)
                    {
                        self.loginView.showError(data);
                    }));
            },
            enumerable: false
        },
		verify : {
            value: function(key, remember)
            {
                var self = this;

                this.interactor.verify(this.pendingSession, key, remember, new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
						self.pendingSession = null;
						self.onTokens(data, self.pendingUser);
						self.getUser();
                    },
                    function(data)
                    {
                        self.loginView.showError(data);
                    }));
            },
            enumerable: false
        },
        // Start-up: ask the proxy how it signs in, then resume this browser's session.
        start : {
            value: function()
            {
                var self = this;
                var user = this.interactor.getLastUser();
                if(user) this.loginView.prefillUser(user);
                // The proxy also remembers it (for incognito windows, which lose localStorage),
                // except when it is public, where it keeps no email and remembers the device
                // in this browser instead of on the server. With a shared account it signs
                // everyone in itself.
                this.interactor.getLastLogin(function(data)
                {
                    if(data && data.shared) return self.useAccount();
                    if(data && data.public) self.loginView.rememberInBrowser();
                    else if(data && data.email && !user) self.loginView.prefillUser(data.email);
                    self.checkToken();
                });
            },
            enumerable: false
        },
        // The proxy's shared account: its tokens come from the proxy, now and at each
        // renewal, and the login form only shows until someone signs in to Blink there.
        useAccount : {
            value: function()
            {
                var self = this;
                this.shared = true;
                this.refresh(function() { self.getUser(); });
            },
            enumerable: false
        },
        // Apply a token response from bling-proxy.py, persist it, and schedule its refresh.
        onTokens : {
            value: function(data, user)
            {
                var self = this;
                var stored = {
                    user: user,
                    access_token: data.access_token,
                    refresh_token: data.refresh_token,
                    hardware_id: data.hardware_id,
                    tier: data.tier,
                    account_id: data.account_id,
                    expires_at: Date.now() + (data.expires_in || 3600) * 1000
                };
                this.interactor.setToken(stored);
                this.interactor.setLastUser(user);
                this.applyToken(stored);

                clearTimeout(this.refreshTimer);
                var delay = Math.max(stored.expires_at - Date.now() - 120000, 10000);
                this.refreshTimer = setTimeout(function() { self.refresh(); }, delay);
            },
            enumerable: false
        },
        applyToken : {
            value: function(stored)
            {
                credentials.region = stored.tier;
                credentials.token = stored.access_token;
                credentials.account = {id: stored.account_id};
            },
            enumerable: false
        },
        refresh : {
            value: function(onDone, tries)
            {
                var self = this;
                tries = tries || 0;
                var stored = this.interactor.getToken();
                if(!this.shared && (!stored || !stored.refresh_token))
                {
                    return;
                }

                var listener = new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        self.onTokens(data, data.email || stored.user);
                        if(onDone) onDone();
                    },
                    function(data)
                    {
                        var rejected = data && data.status >= 400 && data.status < 500;
                        if(!rejected && tries < 8)
                        {
                            // Blink or the proxy is having trouble: again in 2s, 4s, ... up to a minute.
                            clearTimeout(self.refreshTimer);
                            self.refreshTimer = setTimeout(function() { self.refresh(onDone, tries + 1); }, Math.min(2000 * Math.pow(2, tries), 60000));
                            return;
                        }
                        // Refresh token rejected: keep hardware_id (avoids a new 2FA device) but drop the session.
                        if(rejected)
                        {
                            self.interactor.setToken(stored && stored.hardware_id ? {hardware_id: stored.hardware_id} : null);
                        }
                        if(!rejected || !onDone)
                        {
                            document.querySelector('#toast').MaterialSnackbar.showSnackbar({message: rejected ? "Session expired, reload to sign in again" : "Can't reach Blink to renew the session, reload to try again", timeout: 10000});
                        }
                    });
                if(this.shared) this.interactor.account(listener);
                else this.interactor.refresh(stored.refresh_token, stored.hardware_id, listener);
            },
            enumerable: false
        },
        // Drop the session and start over at the login form. The device ID is kept, and so
        // is a remembered device (the proxy's, or this browser's cookie), so Blink may let
        // the next sign-in skip its PIN.
        signOut : {
            value: function()
            {
                var stored = this.interactor.getToken();
                clearTimeout(this.refreshTimer);
                this.interactor.setToken(stored && stored.hardware_id ? {hardware_id: stored.hardware_id} : null);
                location.reload();
            },
            enumerable: false
        },
        checkToken : {
            value: function()
            {
                var self = this;
                var stored = this.interactor.getToken();
                if(!stored || !stored.refresh_token)
                {
                    return;
                }

                if(stored.access_token && stored.expires_at - Date.now() > 120000)
                {
                    this.onTokens({
                        access_token: stored.access_token, refresh_token: stored.refresh_token,
                        hardware_id: stored.hardware_id, tier: stored.tier, account_id: stored.account_id,
                        expires_in: (stored.expires_at - Date.now()) / 1000
                    }, stored.user);
                    this.getUser();
                }
                else
                {
                    this.refresh(function() { self.getUser(); });
                }
            },
            enumerable: false
        },
        getUser : {
            value: function()
            {
                var self = this;
                    
                this.interactor.getUser(new blink.listeners.BaseDecisionListener(
                    function(data)
                    {
                        self.loginView.load(data);
                        self.homescreenView.onLogin(data);
                        self.activityView.onLogin(data);
                        self.networkView.onLogin(data);
                    },
                    function(data)
                    {
                        self.loginView.showError(data);
                    }));
            },
            enumerable: false
        },
    });

    presenters.LoginPresenter = LoginPresenter;
})(blink.presenters);
