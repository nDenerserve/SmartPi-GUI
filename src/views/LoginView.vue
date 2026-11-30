<script lang="ts">
  import {ref} from 'vue';
  import axios from 'axios';
  import { useRoute } from 'vue-router'
  import { useAuthStore } from '../stores/auth';

  import router from '../helpers/router';
  import MainNavigation from '@/components/MainNavigation.vue';

  export default {
    name: 'LoginView',
    components: { MainNavigation },

    data: () => ({
      route: null

    }),

    methods: {
    
    
    },
    created() {
        
    },

    setup() {

      const authStore = useAuthStore();
      const route = useRoute();

      // Already logged in (e.g. hit /login directly with a valid token
      // still in localStorage) - skip the form entirely.
      if (authStore.token) {
        router.push('/');
      }


      const form = ref({
        username: '',
        password: '' ,
      });

      // "new password" form, shown when Login says the password has to be
      // changed first (shipped default password, see stores/auth.ts)
      const minNewPasswordLength = 8;
      const newPasswordForm = ref({
        newpassword: '',
        repeat: '',
      });
      const newPasswordLocalError = ref('');
      const submitNewPassword = () => {
        newPasswordLocalError.value = '';
        if (newPasswordForm.value.newpassword.length < minNewPasswordLength) {
          newPasswordLocalError.value = 'initialpassword_tooshort';
          return;
        }
        if (newPasswordForm.value.newpassword !== newPasswordForm.value.repeat) {
          newPasswordLocalError.value = 'initialpassword_mismatch';
          return;
        }
        if (newPasswordForm.value.newpassword === form.value.password) {
          newPasswordLocalError.value = 'initialpassword_same';
          return;
        }
        authStore.setInitialPassword(redirect, {
          username: form.value.username,
          password: form.value.password,
          newpassword: newPasswordForm.value.newpassword,
        });
      };

      // Views that bounce the user here because they weren't logged in
      // append `?redirect=<path>` (see redirectToLoginWithPath in
      // stores/auth.ts) so login can send them back where they came from
      // instead of always landing on the dashboard.
      let redirect;
      redirect = route.query.redirect
      if(redirect === undefined) {
        redirect = "/";
      }

      return { form, authStore, route, redirect, newPasswordForm, newPasswordLocalError, submitNewPassword, minNewPasswordLength }
       
    },

  }

</script>

<template>
  <MainNavigation />
  <main>
    <div id="main-wrapper" class="container">
      <div class="row justify-content-center">
        <div class="col-xl-10">
          <div class="card border-0">
            <div class="card-body p-0">
              <div class="row no-gutters">
                <div class="col-lg-6">
                  <div class="p-5">
                    <div class="mb-5">
                      <h3 class="h4 font-weight-bold text-theme">Login</h3>
                    </div>

                    <template v-if="authStore.passwordChangeRequired">
                      <h6 class="h5 mb-0">{{ $t("initialpassword_title") }}</h6>
                      <p class="text-muted mt-2 mb-5">
                        {{ $t("initialpassword_message", { min: minNewPasswordLength }) }}
                      </p>

                      <form @submit.prevent="submitNewPassword()">
                        <div class="form-group">
                          <label for="newpassword">{{ $t("users_newpassword") }}</label>
                          <input v-model="newPasswordForm.newpassword" type="password" autocomplete="new-password" class="form-control" id="newpassword" />
                        </div>
                        <div class="form-group mb-5">
                          <label for="newpasswordrepeat">{{ $t("initialpassword_repeat") }}</label>
                          <input v-model="newPasswordForm.repeat" type="password" autocomplete="new-password" class="form-control" id="newpasswordrepeat" />
                        </div>
                        <button type="submit" class="btn btn-theme">{{ $t("initialpassword_submit") }}</button>
                        <button type="button" class="btn btn-link" @click="authStore.cancelPasswordChange()">{{ $t("initialpassword_back") }}</button>
                      </form>
                      <div v-if="newPasswordLocalError" class="alert alert-danger mt-3" role="alert">
                        {{ $t(newPasswordLocalError, { min: minNewPasswordLength }) }}
                      </div>
                      <div v-else-if="authStore.initialPasswordError" class="alert alert-danger mt-3" role="alert">
                        {{ $t("initialpassword_failed") }}: {{ authStore.initialPasswordError }}
                      </div>
                    </template>

                    <template v-else>
                      <h6 class="h5 mb-0">{{ $t("welcomeback") }}!</h6>
                      <p class="text-muted mt-2 mb-5">
                        {{ $t("loginmessage") }}
                      </p>

                      <form @submit.prevent="authStore.loginWithRedirect(redirect,form)">
                        <div class="form-group">
                          <label for="username">{{ $t("username") }}</label>
                          <input v-model="form.username" @focus="authStore.resetLoginerror()" type="username" class="form-control" id="username" />
                        </div>
                        <div class="form-group mb-5">
                          <label for="password">{{ $t("password") }}</label>
                          <input v-model="form.password" @focus="authStore.resetLoginerror()" type="password" class="form-control" id="password" />
                        </div>
                        <button type="submit" class="btn btn-theme">{{ $t("login") }}</button>
                        <!-- <a href="#l" class="forgot-link float-right text-primary">Forgot password?</a> -->
                      </form>
                      <div v-if="authStore.loginerror" class="alert alert-danger" id="login-alert" role="alert">
                        {{ $t("errorloginwrongusernameorpassword") }}
                      </div>

                    </template>
                  </div>
                </div>

                <div class="col-lg-6 d-none d-lg-inline-block">
                  <div class="account-block rounded-right">
                    <div class="overlay rounded-right"></div>
                    <div class="account-testimonial">
                      <!-- <h4 class="text-white mb-4">This  beautiful theme yours!</h4>
                                      <p class="lead text-white">"Best investment i made for a long time. Can only recommend it for other users."</p>
                                      <p>- Admin User</p> -->
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <!-- end card-body -->
          </div>
          <!-- end card -->
          <!-- <p class="text-muted text-center mt-3 mb-0">Don't have an account? <a href="register.html" class="text-primary ml-1">register</a> </p> -->
          <!-- end row -->
        </div>
        <!-- end col -->
      </div>
      <!-- Row -->
    </div>
  </main>
</template>




<style scoped src="../assets/css/Login-with-overlay-image.css" />

