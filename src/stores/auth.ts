import { defineStore } from 'pinia';
import axios from 'axios';
import { useLocalStorage } from '@vueuse/core';
import api from '../helpers/api';


// import { router } from '@/helpers';


// Auth/session store (Options API style Pinia store).
// Note: `this.router` used throughout the actions below is not defined in
// this store at all - it's injected into every store instance by the Pinia
// plugin registered in main.ts (`pinia.use(({ store }) => { store.router = ... })`),
// so all stores can navigate without importing the router module directly.
export const useAuthStore = defineStore('auth', {
    state: () => ({
        // initialize state from local storage to enable user to stay logged in
        // user: JSON.parse(localStorage.getItem('user')),
        // returnUrl: null
        // Auth token, kept in localStorage so the session survives a page reload.
        tokenState: localStorage.getItem('token'),
        loginerrorState: false,
        // Login answered "password must be changed first" (see loginWithRedirect).
        passwordChangeRequiredState: false,
        // Server message of a failed setInitialPassword, '' if none.
        initialPasswordErrorState: '',
        // authUser: null,
    }),
    getters: {
        // user: (state) => state.authUser,
        token: (state) => state.tokenState,
        loginerror: (state) => state.loginerrorState,
        passwordChangeRequired: (state) => state.passwordChangeRequiredState,
        initialPasswordError: (state) => state.initialPasswordErrorState,
    },
    actions: {
        // Logs in and always redirects to the dashboard root afterwards.
        async login(data: { username: any; password: any; }) {
            await this.loginWithRedirect('/', data);
        },
        // Same as login(), but redirects to an arbitrary path afterwards -
        // used when the user was bounced to /login with a `?redirect=` query
        // param (see redirectToLoginWithPath below; LoginView.vue reads that
        // query param and passes it in here after a successful login).
        // A 403 with `passwordChangeRequired` means the password was right
        // but must be changed first (e.g. the shipped default password):
        // LoginView then asks for a new one and calls setInitialPassword.
        async loginWithRedirect(redirect, data: { username: any; password: any; }) {
            this.loginerrorState = false;
            this.initialPasswordErrorState = '';
            // the response interceptor resolves failed requests with the
            // Axios error (see helpers/api.ts), hence `any`
            const tokenState: any = await api.post('/login', {
                username: data.username,
                password: data.password
            });
            if (tokenState.data) {
                this.passwordChangeRequiredState = false;
                localStorage.setItem('token', tokenState.data.token);
                this.tokenState = localStorage.getItem('token');
                this.router.push(redirect);
            } else if (tokenState.response?.status === 403 && tokenState.response.data?.passwordChangeRequired) {
                this.passwordChangeRequiredState = true;
            } else {
                this.loginerrorState = true;
            }
        },
        // Sets the new password of an account that must change its password
        // before logging in; the answer is a normal login token.
        async setInitialPassword(redirect, data: { username: any; password: any; newpassword: any; }) {
            this.initialPasswordErrorState = '';
            const tokenState: any = await api.post('/login/initialpassword', {
                username: data.username,
                password: data.password,
                newpassword: data.newpassword
            });
            if (tokenState.data?.token) {
                this.passwordChangeRequiredState = false;
                localStorage.setItem('token', tokenState.data.token);
                this.tokenState = localStorage.getItem('token');
                this.router.push(redirect);
            } else {
                this.initialPasswordErrorState = tokenState.response?.data?.message || 'error';
            }
        },
        // Back from the "new password" form to the normal login form.
        cancelPasswordChange() {
            this.passwordChangeRequiredState = false;
            this.initialPasswordErrorState = '';
        },
        // Explicit user-triggered logout (e.g. clicking "log out" in the nav).
        logout() {
            console.log("logout()");
            // this.user = null;
            this.tokenState = null;
            localStorage.removeItem('token');
            this.router.push('/login');
            // this.router.push('/');
        },
        resetLoginerror() {
            this.loginerrorState = false;
        },
        // Silent variant of logout() (no console.log, no path param).
        // Currently unused elsewhere in the app; kept for callers that want
        // to clear the session without also wanting redirectToLoginWithPath's
        // return-path behavior.
        redirectToLogin() {
            // this.user = null;
            this.tokenState = null;
            localStorage.removeItem('token');
            this.router.push('/login');
        }
        ,
        // Same as redirectToLogin(), but remembers where the user was so
        // they can be sent back there after logging in again.
        redirectToLoginWithPath(path) {
            // this.user = null;
            this.tokenState = null;
            localStorage.removeItem('token');
            this.router.push('/login?redirect='+path);
        }
    }
});